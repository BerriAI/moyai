"""Source-bound Slack controls over the existing stop/deferred-result runtime.

The signed inbox is the capability's source, not a web-read bypass. A resume
requires a durable command receipt, the same individual and thread as the
original task, and exactly the deferred results accepted in that transaction.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import DeferredToolResults
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_authority import BotExecutionAuthority
from .bot_execution_models import BotSession
from .bot_slack_models import BotSlackApp, BotSlackSubscription, BotSlackThread
from .contracts import NewMessage
from .models import Event, Session, SlackInbox, Turn, User
from .product_slack_controls import deferred, question_results
from .product_slack_events import SlackCommand, SlackMessage
from .slack_questions import SlackQuestions

if TYPE_CHECKING:
    from .database import Database


PREFIX = "bot-slack-control:"


@dataclass(frozen=True)
class BotSlackResume:
    receipt_id: int


def additional_command(prompt: str) -> SlackCommand | None:
    match = re.fullmatch(r"/?(approve|reject|stop|status)(?:\s+([\s\S]*))?", prompt.strip(), re.IGNORECASE)
    return SlackCommand(match[1].lower(), (match[2] or "").strip()) if match else None


def pending_fingerprint(database: Database, turn: Turn) -> str:
    return hashlib.sha256(TypeAdapter(Any).dump_json(deferred(database, turn))).hexdigest()


def waiting_text(database: Database, turn: Turn) -> str:
    pending = deferred(database, turn)
    requests = SlackQuestions.requests(pending)
    headers = [question.header for request in requests for question in request.questions]
    repeated = len(headers) != len(set(headers))
    lines = ["I need a reply from the person who started this task."]
    for request in requests:
        if repeated:
            lines.append(f"\nQuestion group `{request.id}`:")
        for question in request.questions:
            lines += [f"\n{question.header}: {question.question}"]
            lines.extend(f"• {option.label}" for option in question.options)
    if requests:
        lines.append(f"\nReply in this thread: `answer {turn.id} <your answer>`.")
        if repeated:
            template = {request.id: {question.header: "<answer>" for question in request.questions}
                        for request in requests}
            lines += [
                "Some headings repeat. Use the question group IDs shown above, with heading answers inside each group:",
                json.dumps(template, ensure_ascii=False),
            ]
        else:
            lines.append("For multiple questions, use a JSON object keyed by question heading.")
        if any(question.multi_select for request in requests for question in request.questions):
            lines.append("For multiple choices, use an array of option labels; for a written answer, use a string.")
    for call in pending.approvals:
        lines += [
            f"\nApproval requested: {call.tool_name}",
            json.dumps(call.args_as_dict(), ensure_ascii=False),
            f"`approve {turn.id} {call.tool_call_id}` or `reject {turn.id} {call.tool_call_id}`",
        ]
    if any(call.tool_name != "ask_user_question" for call in pending.calls):
        lines += [
            ("\nThis task also needs a secure input that this Slack bot cannot collect yet. "
             "Do not paste credentials into Slack."),
        ]
    lines.append(f"\nUse `status {turn.id}` to check this task or `stop {turn.id}` to stop it.")
    return "\n".join(lines)


class BotSlackControls:
    def __init__(self, database: Database):
        self.database = database

    async def authorize(
        self, db: AsyncSession, actor: User, inbox_id: str, turn_id: str,
    ) -> tuple[Session, Turn, BotExecutionAuthority, SlackMessage]:
        inputs = self.database.bot_slack_inputs
        inbox = await db.get(SlackInbox, inbox_id, populate_existing=True)
        if inbox is None or inbox.status not in {"bot_pending", "bot_controlled", "bot_rejected"}:
            raise PermissionError("This control has no verified Slack input.")
        saved = inputs.envelope(inbox)
        app = await db.get(BotSlackApp, saved.bot_id, populate_existing=True)
        if app is None:
            raise PermissionError("The Slack app is unavailable.")
        _, message = inputs.message(saved, app)
        if message is None or message.command is None:
            raise PermissionError("This input is not a bot control.")
        inputs.channel(app, message)
        sender = await inputs.identities.resolve(db, message.origin["team_id"], message.origin["user_id"])
        if sender.user_id != actor.id:
            raise PermissionError("A control cannot replace its Slack sender.")
        # Publication starts from a persisted User, not a browser admission.
        # Project only the signed input's freshly verified individual; saved
        # turn authority below still rejects any changed grant or relationship.
        actor = await inputs.identities.actor(db, sender)
        turn = await db.get(Turn, turn_id, populate_existing=True)
        if turn is None or turn.actor_id != actor.id:
            raise HTTPException(403, "Only the person who started this task can control it.")
        authorized = await self.database.bot_execution.authorize(db, turn, lock=True)
        if authorized is None or authorized[0].slack is None:
            raise PermissionError("This control requires an admitted Slack bot task.")
        authority = authorized[0]
        source = authority.slack
        assert source is not None
        if (
            authority.bot_id != saved.bot_id or source.installation_id != app.id
            or source.installation_generation != saved.generation or source.sender_link != sender.link
            or any(getattr(source, key) != message.origin[key] for key in (
                "team_id", "channel_id", "thread_ts", "user_id",
            ))
            or Decimal(message.origin["message_ts"]) <= Decimal(source.message_ts)
        ):
            raise PermissionError("The control must come from the original sender and thread after the task.")
        root_id = await inputs.root_session_id(db, authority)
        if root_id != turn.session_id:
            from .bot_coordinator_events import BotCoordinatorEvents

            root = await db.get(Session, root_id, populate_existing=True)
            child = await db.get(BotSession, turn.session_id)
            if (
                child is not None and child.role == "coordinator"
                and await BotCoordinatorEvents(self.database).result_route(db, turn)
            ):
                # Same verified route as publication. Sender, installation,
                # thread, timestamp and authority were checked above.
                session = await self.database.execution_session(db, turn.session_id, actor, turn=turn)
                return session, turn, authority, message
            if (
                root is None or root.deleted or root.archived
                or child is None or child.role != "child" or child.audience != authority.session_audience
            ):
                raise PermissionError("Slack controls require the original conversation or its managed child.")
            task_control = message.command.name in {"stop", "status"} and message.command.argument == turn.id
            if (
                root.status == "stopped" and not task_control
                and not await self.database.bot_execution.recycled_coordinator(db, root, authority.bot_id)
            ):
                raise PermissionError("The main task was stopped. Its child can only report status or stop.")
            await self.database.bot_execution.require_child(db, child)
        session = await self.database.execution_session(db, turn.session_id, actor, turn=turn)
        return session, turn, authority, message

    async def _target(
        self, db: AsyncSession, actor: User, inbox_id: str, command: SlackCommand,
        thread: BotSlackThread | BotSlackSubscription,
    ) -> tuple[Session, Turn, BotExecutionAuthority, str]:
        # Both accepted controls and rejection notices bind to the explicit task.
        # Only bare status/stop can select the latest task in this thread.
        root, latest = await self.database.bot_slack_inputs.control_target(db, thread)
        parts = command.argument.split(maxsplit=1)
        target = parts[0] if parts else latest if command.name in {"stop", "status"} else None
        if target is None:
            raise HTTPException(409, "This Slack thread has no task to control.")
        session, turn, authority, _ = await self.authorize(db, actor, inbox_id, target)
        if session.id != root.id:
            # Root before child matches the delegation/admission lock order.
            await db.execute(update(Session).where(
                Session.id == session.id,
            ).values(revision=Session.revision + 1))
            await db.refresh(session)
            await db.refresh(turn)
        return session, turn, authority, parts[1] if len(parts) == 2 else ""

    async def consume(
        self, db: AsyncSession, actor: User, inbox: SlackInbox, app: BotSlackApp,
        message: SlackMessage, thread: BotSlackThread | BotSlackSubscription | None,
    ) -> Turn | None:
        from .bot_slack_delivery import enqueue
        from .bot_slack_inputs import message_body

        command = message.command
        assert command is not None
        if command.name not in {"stop", "status", "answer", "approve", "reject"}:
            raise HTTPException(409, "This Slack bot supports status, stop, answer, approve and reject.")
        if command.name in {"stop", "status"} and len(command.argument.split()) > 1:
            raise HTTPException(422, "Use stop or status with at most one exact task ID.")
        if thread is None:
            raise HTTPException(409, "Reply in an existing bot task's Slack thread to control it.")
        if command.name in {"answer", "approve", "reject"} and len(command.argument.split(maxsplit=1)) != 2:
            raise HTTPException(422, f"Reply {command.name} followed by the task ID and answer or approval ID.")
        body = message_body(message, actor.id, app.id, app.generation)
        identity = PREFIX + body.request_key
        previous_receipt = await db.scalar(select(Event).where(Event.identity == identity))
        if previous_receipt is not None:
            value = json.loads(self.database.security.unseal(previous_receipt.content))
            await self.authorize(db, actor, inbox.id, previous_receipt.turn_id)
            if value["sender_id"] != actor.id or value["fingerprint"] != self.database.bot_slack_inputs.fingerprint(body):
                raise HTTPException(409, "This Slack control belongs to a different input.")
            inbox.status = "bot_controlled"
            return await db.get(Turn, value["resumed_turn_id"]) if value.get("resumed_turn_id") else None

        # Serialize against admission, settlement and Stop in the same order.
        session, turn, authority, argument = await self._target(db, actor, inbox.id, command, thread)
        value: dict[str, Any] = {
            "inbox_id": inbox.id, "sender_id": actor.id,
            "fingerprint": self.database.bot_slack_inputs.fingerprint(body),
        }
        receipt = Event(
            session_id=session.id, turn_id=turn.id, kind="bot_slack_control",
            identity=identity, content=self.database.security.seal(value),
        )
        db.add(receipt)
        await db.flush()
        resumed = None
        from .bot_clarifications import PENDING, BotClarifications
        clarifications = BotClarifications(self.database)
        decision = await clarifications.item(db, turn.id)
        detached = decision is not None and decision.kind == PENDING
        if command.name == "status":
            # Status is safe even after the root stops. Pending decisions have
            # their own delivery, whose publication fence is checked separately.
            text = f"Task {turn.id}: {turn.status}."
        elif command.name == "stop":
            if detached:
                await clarifications.cancel(db, actor, turn)
                text = f"Cancelled the pending question for task {turn.id}."
            else:
                if session.active_turn != turn.id:
                    raise HTTPException(409, "This exact task is no longer active. Check its current status.")
                # Native Stop stops the whole session, including queued inputs.
                # Never let an old target cancel a newer request or another sender.
                other = await db.scalar(select(Turn.id).where(
                    Turn.session_id == session.id, Turn.id != turn.id,
                    Turn.status.in_(["queued", "starting", "running", "waiting", "steering", "signal_sent", "accepted"]),
                ).limit(1))
                if other is not None:
                    raise HTTPException(409, "This conversation has another pending task. Stop cannot target only this task.")
                await self.database._stop_in(db, session)
                text = f"Stop requested for task {turn.id}."
        else:
            if turn.status != "waiting" or (session.active_turn != turn.id and not detached):
                raise HTTPException(409, "This exact task is no longer waiting for that reply.")
            pending = deferred(self.database, turn)
            fingerprint = pending_fingerprint(self.database, turn)
            answers = await db.scalar(select(Event).where(Event.identity == "bot-slack-replies:" + turn.id))
            saved = json.loads(self.database.security.unseal(answers.content)) if answers else {
                "fingerprint": fingerprint, "sender_id": actor.id, "calls": {}, "approvals": {},
            }
            if saved["fingerprint"] != fingerprint or saved["sender_id"] != actor.id:
                raise HTTPException(409, "The deferred request changed before this reply.")
            if command.name == "answer":
                saved["calls"].update(question_results(pending, argument.strip()))
            else:
                call_id = argument.strip()
                if call_id not in {call.tool_call_id for call in pending.approvals}:
                    raise HTTPException(422, "Choose an approval ID from this task's current request.")
                saved["approvals"][call_id] = command.name == "approve"
            results = pending.build_results(calls=saved["calls"], approvals=saved["approvals"])
            if answers is None:
                answers = Event(
                    session_id=session.id, turn_id=turn.id, kind="bot_slack_replies",
                    identity="bot-slack-replies:" + turn.id, content=self.database.security.seal(saved),
                )
                db.add(answers)
            else:
                answers.content = self.database.security.seal(saved)
            text = "Your reply was saved. Complete the remaining questions or approvals to continue."
            if pending.remaining(results) is None:
                serialized = TypeAdapter(DeferredToolResults).dump_python(results, mode="json")
                value.update(results=serialized, pending_fingerprint=fingerprint)
                receipt.content = self.database.security.seal(value)
                await db.flush()
                resumed = await self.database._resume(
                    actor, session.id, turn.id, identity, serialized,
                    self.database.security.object_id(json.dumps(serialized, sort_keys=True).encode()),
                    transaction=db, reply=body, bot_control=BotSlackResume(receipt.id),
                )
                value["resumed_turn_id"] = resumed.id
                text = "Your reply was saved. The task is continuing."
        value["text"] = text
        receipt.content = self.database.security.seal(value)
        inbox.status = "bot_controlled"
        await enqueue(self.database, db, turn, authority, text, kind="control", control_id=receipt.id)
        return resumed

    async def reject(self, inbox_id: str) -> bool:
        """Explain an invalid command only to its still-authorized task owner.

        No model turn or substitute user is created for an error. Unknown users,
        unselected channels and commands without an existing task stay silent.
        """
        from .bot_slack_delivery import enqueue
        from .bot_slack_inputs import message_body

        async with self.database._admission_session(None) as db:
            inbox = await db.get(SlackInbox, inbox_id, with_for_update=True, populate_existing=True)
            if inbox is None or inbox.status != "bot_pending":
                return False
            verified = await self.database.bot_slack_inputs.inspect(db, inbox, lock=True)
            if verified is None or verified.message.command is None or verified.thread is None:
                return False
            command = verified.message.command
            if command.name not in {"stop", "status", "answer", "approve", "reject"}:
                return False
            session, turn, authority, _ = await self._target(
                db, verified.actor, inbox.id, command, verified.thread,
            )
            body = message_body(
                verified.message, verified.actor.id, verified.app.id, verified.app.generation,
            )
            identity = "bot-slack-rejected:" + body.request_key
            previous = await db.scalar(select(Event).where(Event.identity == identity))
            if previous is None:
                text = (
                    "I couldn't apply that command. Use `status` or `stop` for the main task, "
                    "`status <task ID>` or `stop <task ID>` for an exact task, or reply to the current request with "
                    "`answer <task ID> <answer>`, `approve <task ID> <approval ID>`, "
                    "or `reject <task ID> <approval ID>`. "
                    "The task and approval IDs must match the request in this thread."
                )
                receipt = Event(
                    session_id=session.id, turn_id=turn.id, kind="bot_slack_rejected", identity=identity,
                    content=self.database.security.seal({
                        "inbox_id": inbox.id, "sender_id": verified.actor.id,
                        "fingerprint": self.database.bot_slack_inputs.fingerprint(body),
                    }),
                )
                db.add(receipt)
                await db.flush()
                await enqueue(self.database, db, turn, authority, text, kind="notice", control_id=receipt.id)
            inbox.status = "bot_rejected"
            return True

    async def resume_session(
        self, db: AsyncSession, proof: BotSlackResume, actor: User, session_id: str,
        previous_id: str, request_key: str, results: dict[str, Any], reply: NewMessage | None,
    ) -> Session:
        from .bot_slack_inputs import message_body

        receipt = await db.get(Event, proof.receipt_id)
        if (
            receipt is None or receipt.kind != "bot_slack_control" or receipt.identity != request_key
            or receipt.turn_id != previous_id or receipt.session_id != session_id
        ):
            raise PermissionError("The Slack resume requires its original command receipt.")
        value = json.loads(self.database.security.unseal(receipt.content))
        session, turn, authority, message = await self.authorize(db, actor, value["inbox_id"], previous_id)
        source = authority.slack
        assert source is not None
        if (
            value.get("results") != results or value["sender_id"] != actor.id
            or value.get("pending_fingerprint") != pending_fingerprint(self.database, turn)
            or message.command is None or message.command.name not in {"answer", "approve", "reject"}
            or message.command.argument.split(maxsplit=1)[:1] != [turn.id]
            or reply != message_body(message, actor.id, source.installation_id, source.installation_generation)
        ):
            raise PermissionError("The Slack resume cannot replace the accepted deferred results or sender.")
        return session
