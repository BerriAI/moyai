"""Authenticated bot controls. Runtime authority stays in the bot service."""

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy.exc import SQLAlchemyError

from .api_views import SessionSummary, TurnView, session_view, turn_view
from .billing.product_billing import BillingReadError
from .billing.product_billing_routes import accounting_failure
from .bot_access_contracts import (
    BotAccessDecided,
    BotAccessDecision,
    BotAccessEdit,
    BotAccessRequests,
    BotAccessStatus,
)
from .bot_access_requests import BotAccessRequestsService
from .bot_account_contracts import BotAccountDecision, BotAccountResolution
from .bot_account_decisions import decide as decide_account
from .bot_contracts import (
    BotAutomationPolicyEdit,
    BotAutomationPolicyView,
    BotChatHistory,
    BotConnectionAccess,
    BotConnectionAdd,
    BotConnectionRemoved,
    BotConnectionRevoke,
    BotConnections,
    BotControl,
    BotCreate,
    BotDelete,
    BotDeletion,
    BotEdit,
    BotList,
    BotMemberEdit,
    BotMemberRemove,
    BotMemoryDelete,
    BotMemoryDeleted,
    BotMemoryFile,
    BotMemoryFiles,
    BotModels,
    BotModelsEdit,
    BotOverview,
    BotPersonalConnectionGrant,
    BotSettings,
    BotSharing,
    BotSummary,
    BotWorkFilter,
    BotWorkList,
    BotWorkScope,
)
from .bot_inbox import BotInboxService
from .bot_inbox_contracts import BotInbox, BotInboxChanged, BotInboxEdit, InboxView
from .bot_memory_library import BotMemoryLibrary
from .bot_peer_contracts import BotPeer, BotPeerAdd, BotPeerRemove, BotPeerRemoved, BotPeersView
from .bot_peer_request_contracts import (
    BotPeerRequestDecided,
    BotPeerRequestDecision,
    BotPeerRequestEdit,
    BotPeerRequestReviews,
    BotPeerRequestsSent,
    BotPeerRequestStatus,
)
from .bot_usage import BotBudgetEdit, BotUsage, BotUsageService
from .bot_work import list_overview, list_work
from .contracts import NewMessage
from .models import User


def routes(runtime, actor) -> APIRouter:
    from .bot_promise_routes import routes as promise_routes
    from .bot_secrets import routes as secret_routes
    from .bot_task_routes import routes as task_routes
    from .bot_template_routes import routes as template_routes

    router = APIRouter()
    router.include_router(secret_routes(runtime, actor))
    router.include_router(task_routes(runtime, actor))
    router.include_router(promise_routes(runtime, actor))
    router.include_router(template_routes(runtime, actor))
    bots = runtime.database.bots
    resources = runtime.database.bot_resources
    memory = BotMemoryLibrary(runtime.database, runtime.stores)
    usage = BotUsageService(runtime.database)
    inbox = BotInboxService(runtime)
    access = BotAccessRequestsService(runtime.database)

    @router.get("/api/bot-peer-access-requests", operation_id="listBotPeerAccessRequests")
    async def peer_requests_for_creator(
        response: Response, before: str | None = Query(default=None, min_length=1, max_length=100),
        limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotPeerRequestReviews:
        response.headers["Cache-Control"] = "no-store"
        return await runtime.database.bot_peer_requests.reviews(user, before=before, limit=limit)

    @router.get("/api/bots/{bot_id}/peer-access-requests", operation_id="getBotPeerAccessRequests")
    async def peer_requests_for_target(
        bot_id: UUID, response: Response, before: str | None = Query(default=None, min_length=1, max_length=100),
        limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotPeerRequestReviews:
        response.headers["Cache-Control"] = "no-store"
        return await runtime.database.bot_peer_requests.reviews(user, target_id=str(bot_id), before=before, limit=limit)

    @router.put("/api/bots/{bot_id}/peer-access-requests/{request_id}", operation_id="decideBotPeerAccessRequest")
    async def decide_peer_request(
        bot_id: UUID, request_id: UUID, body: BotPeerRequestDecision, response: Response,
        user: User = Depends(actor),
    ) -> BotPeerRequestDecided:
        response.headers["Cache-Control"] = "no-store"
        return await runtime.database.bot_peer_requests.decide(user, str(bot_id), str(request_id), body)

    @router.get("/api/bots/{bot_id}/peer-requests", operation_id="listSentBotPeerRequests")
    async def sent_peer_requests(
        bot_id: UUID, response: Response, before: str | None = Query(default=None, min_length=1, max_length=100),
        limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotPeerRequestsSent:
        response.headers["Cache-Control"] = "no-store"
        return await runtime.database.bot_peer_requests.sent(user, str(bot_id), before=before, limit=limit)

    @router.get("/api/bots/{bot_id}/peer-requests/{target_id}", operation_id="getBotPeerRequest")
    async def peer_request_status(
        bot_id: UUID, target_id: UUID, response: Response, user: User = Depends(actor),
    ) -> BotPeerRequestStatus:
        response.headers["Cache-Control"] = "no-store"
        return await runtime.database.bot_peer_requests.status(user, str(bot_id), str(target_id))

    @router.put("/api/bots/{bot_id}/peer-requests/{target_id}", operation_id="updateBotPeerRequest")
    async def edit_peer_request(
        bot_id: UUID, target_id: UUID, body: BotPeerRequestEdit, response: Response, user: User = Depends(actor),
    ) -> BotPeerRequestStatus:
        response.headers["Cache-Control"] = "no-store"
        return await runtime.database.bot_peer_requests.edit(user, str(bot_id), str(target_id), body)

    @router.get("/api/bots/{bot_id}/peers", operation_id="listBotPeers")
    async def peers(
        bot_id: UUID, response: Response, query: str = Query(default="", max_length=100),
        user: User = Depends(actor),
    ) -> BotPeersView:
        response.headers["Cache-Control"] = "no-store"
        return await runtime.database.bot_peers.listing(user, str(bot_id), query=query)

    @router.post("/api/bots/{bot_id}/peers", operation_id="addBotPeer")
    async def add_peer(
        bot_id: UUID, body: BotPeerAdd, response: Response, user: User = Depends(actor),
    ) -> BotPeer:
        response.headers["Cache-Control"] = "no-store"
        return await runtime.database.bot_peers.add(user, str(bot_id), body)

    @router.put("/api/bots/{bot_id}/peers/{grant_id}/revoke", operation_id="revokeBotPeer")
    async def revoke_peer(
        bot_id: UUID, grant_id: UUID, body: BotPeerRemove, response: Response, user: User = Depends(actor),
    ) -> BotPeerRemoved:
        response.headers["Cache-Control"] = "no-store"
        return await runtime.database.bot_peers.revoke(user, str(bot_id), str(grant_id), body.revision)

    @router.get("/api/bots/{bot_id}/access-request", operation_id="getBotAccessRequest")
    async def access_status(bot_id: UUID, response: Response, user: User = Depends(actor)) -> BotAccessStatus:
        response.headers["Cache-Control"] = "no-store"
        return await access.status(user, str(bot_id))

    @router.put("/api/bots/{bot_id}/access-request", operation_id="updateBotAccessRequest")
    async def edit_access_request(
        bot_id: UUID, body: BotAccessEdit, response: Response, user: User = Depends(actor),
    ) -> BotAccessStatus:
        response.headers["Cache-Control"] = "no-store"
        return await access.edit(user, str(bot_id), body)

    @router.get("/api/bots/{bot_id}/access-requests", operation_id="getBotAccessRequests")
    async def access_requests(
        bot_id: UUID, response: Response,
        before: UUID | None = None, limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotAccessRequests:
        response.headers["Cache-Control"] = "no-store"
        return await access.listing(user, bot_id=str(bot_id), before=str(before) if before else None, limit=limit)

    @router.get("/api/bot-access-requests", operation_id="listBotAccessRequests")
    async def access_notifications(
        response: Response, before: UUID | None = None, limit: int = Query(default=50, ge=1, le=100),
        user: User = Depends(actor),
    ) -> BotAccessRequests:
        response.headers["Cache-Control"] = "no-store"
        return await access.listing(user, bot_id=None, before=str(before) if before else None, limit=limit)

    @router.put("/api/bots/{bot_id}/access-requests/{request_id}", operation_id="decideBotAccessRequest")
    async def decide_access(
        bot_id: UUID, request_id: UUID, body: BotAccessDecision, response: Response, user: User = Depends(actor),
    ) -> BotAccessDecided:
        response.headers["Cache-Control"] = "no-store"
        return await access.decide(user, str(bot_id), str(request_id), body)

    @router.get("/api/bot-inbox", operation_id="listBotInbox")
    async def all_inbox(
        response: Response, view: InboxView = "open",
        before: str | None = Query(default=None, min_length=1, max_length=100),
        limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotInbox:
        response.headers["Cache-Control"] = "no-store"
        return await inbox.listing(user, bot_id=None, view=view, before=before, limit=limit)

    @router.get("/api/bots/{bot_id}/inbox", operation_id="getBotInbox")
    async def bot_inbox(
        bot_id: str, response: Response, view: InboxView = "open",
        before: str | None = Query(default=None, min_length=1, max_length=100),
        limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotInbox:
        response.headers["Cache-Control"] = "no-store"
        return await inbox.listing(user, bot_id=bot_id, view=view, before=before, limit=limit)

    @router.put("/api/bots/{bot_id}/inbox/{item_key}", operation_id="updateBotInboxItem")
    async def edit_inbox(
        bot_id: str, item_key: str, body: BotInboxEdit, response: Response, user: User = Depends(actor),
    ) -> BotInboxChanged:
        response.headers["Cache-Control"] = "no-store"
        return await inbox.edit(user, bot_id, item_key, body)

    @router.post("/api/bots/{bot_id}/delete", operation_id="deleteBot")
    async def delete_bot(bot_id: str, body: BotDelete, user: User = Depends(actor)) -> BotDeletion:
        from .bot_deletion import BotDeletionService

        return await BotDeletionService(runtime).request(user, bot_id, body)

    @router.get("/api/bots/{bot_id}/usage", operation_id="getBotUsage")
    async def bot_usage(bot_id: str, response: Response, user: User = Depends(actor)) -> BotUsage:
        response.headers["Cache-Control"] = "no-store"
        try:
            return await usage.report(user, bot_id)
        except BillingReadError:
            raise HTTPException(503, "Bot accounting evidence is unavailable or needs reconciliation.") from None
        except (SQLAlchemyError, TimeoutError) as error:
            raise accounting_failure(error) from None

    @router.put("/api/bots/{bot_id}/usage/limit", operation_id="setBotUsageLimit")
    async def set_usage_limit(
        bot_id: str, body: BotBudgetEdit, response: Response, user: User = Depends(actor),
    ) -> BotUsage:
        response.headers["Cache-Control"] = "no-store"
        try:
            return await usage.edit(user, bot_id, body)
        except BillingReadError:
            raise HTTPException(503, "Bot accounting evidence is unavailable or needs reconciliation.") from None
        except (SQLAlchemyError, TimeoutError) as error:
            raise accounting_failure(error) from None

    @router.post("/api/bots/{bot_id}/conversation", operation_id="openBotConversation")
    async def conversation(bot_id: str, user: User = Depends(actor)) -> SessionSummary:
        return SessionSummary.model_validate(session_view(await runtime.database.bot_execution.open(user, bot_id)))

    @router.get("/api/bots/{bot_id}/history", operation_id="listBotChatHistory")
    async def chat_history(
        bot_id: str, before: str | None = Query(default=None, min_length=1, max_length=36),
        limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotChatHistory:
        return await runtime.database.bot_execution.history(user, bot_id, before=before, limit=limit)

    @router.get("/api/bots/{bot_id}/work", operation_id="listBotWork")
    async def work(
        bot_id: str, view: BotWorkFilter = "all",
        before: str | None = Query(default=None, min_length=1, max_length=36),
        limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotWorkList:
        return await list_work(runtime.database, user, bot_id, view=view, before=before, limit=limit)

    async def submitted(user: User, bot_id: str, body: NewMessage, request: Request, session_id: str | None = None) -> TurnView:
        try:
            return TurnView.model_validate(turn_view(await runtime.database.bot_execution.submit(
                user, bot_id, body, session_id=session_id, received_at=request.state.moyai_received_at,
            )))
        except PermissionError as stopped:  # As while the bot's creator is signed out: the bot is stopped, not broken.
            raise HTTPException(409, str(stopped)) from None

    @router.post("/api/bots/{bot_id}/messages", status_code=202, operation_id="createBotMessage")
    async def message(bot_id: str, body: NewMessage, request: Request, user: User = Depends(actor)) -> TurnView:
        return await submitted(user, bot_id, body, request)

    @router.post("/api/bots/{bot_id}/sessions/{session_id}/messages", status_code=202, operation_id="createBotSessionMessage")
    async def session_message(
        bot_id: str, session_id: str, body: NewMessage, request: Request, user: User = Depends(actor),
    ) -> TurnView:
        return await submitted(user, bot_id, body, request, session_id)

    @router.get("/api/bot-connections/given", operation_id="listGivenBotConnections")
    async def given_connections(response: Response, user: User = Depends(actor)) -> list[BotConnectionAccess]:
        response.headers["Cache-Control"] = "no-store"
        return await resources.given(user)

    @router.get("/api/bots", operation_id="listBots")
    async def listing(archived: bool = False, user: User = Depends(actor)) -> BotList:
        return BotList(items=await bots.list(user, archived=archived))

    @router.get("/api/bot-work", operation_id="listBotOverview")
    async def overview(
        scope: BotWorkScope = "all", view: BotWorkFilter = "all",
        search: str = Query(default="", max_length=200),
        before: str | None = Query(default=None, min_length=1, max_length=36),
        limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotOverview:
        return await list_overview(
            runtime.database, user, scope=scope, view=view, search=search, before=before, limit=limit,
        )

    @router.post("/api/bots", operation_id="createBot")
    async def create(body: BotCreate, user: User = Depends(actor)) -> BotSettings:
        return await bots.create(user, body)

    @router.get("/api/bots/{bot_id}", operation_id="getBot")
    async def read(bot_id: str, user: User = Depends(actor)) -> BotSummary:
        return await bots.read(user, bot_id)

    @router.get("/api/bots/{bot_id}/settings", operation_id="getBotSettings")
    async def settings(bot_id: str, user: User = Depends(actor)) -> BotSettings:
        return await bots.settings(user, bot_id)

    @router.patch("/api/bots/{bot_id}/settings", operation_id="updateBotSettings")
    async def edit(bot_id: str, body: BotEdit, user: User = Depends(actor)) -> BotSettings:
        return await bots.edit(user, bot_id, body)

    @router.get("/api/bots/{bot_id}/models", operation_id="getBotModels")
    async def models(bot_id: str, user: User = Depends(actor)) -> BotModels:
        return await bots.models(user, bot_id)

    @router.get("/api/bots/{bot_id}/automation-policy", operation_id="getBotAutomationPolicy")
    async def automation_policy(
        bot_id: UUID, response: Response, user: User = Depends(actor),
    ) -> BotAutomationPolicyView:
        response.headers["Cache-Control"] = "no-store"
        return await bots.automation_policy(user, str(bot_id))

    @router.put("/api/bots/{bot_id}/automation-policy", operation_id="setBotAutomationPolicy")
    async def set_automation_policy(
        bot_id: UUID, body: BotAutomationPolicyEdit, response: Response, user: User = Depends(actor),
    ) -> BotAutomationPolicyView:
        response.headers["Cache-Control"] = "no-store"
        return await bots.set_automation_policy(user, str(bot_id), body)

    @router.put("/api/bots/{bot_id}/models", operation_id="setBotModels")
    async def set_models(bot_id: str, body: BotModelsEdit, user: User = Depends(actor)) -> BotModels:
        return await bots.set_models(user, bot_id, body)

    @router.get("/api/bots/{bot_id}/memory", operation_id="listBotMemory")
    async def memory_files(
        bot_id: str, prefix: str = Query(default="", max_length=1024), user: User = Depends(actor),
    ) -> BotMemoryFiles:
        return await memory.listing(user, bot_id, prefix)

    @router.get("/api/bots/{bot_id}/memory/file", operation_id="getBotMemoryFile")
    async def memory_file(
        bot_id: str, path: str = Query(min_length=1, max_length=1024),
        scope_id: str = Query(pattern=r"^[0-9a-f]{64}$"), user: User = Depends(actor),
    ) -> BotMemoryFile:
        return await memory.read(user, bot_id, path, scope_id)

    @router.post("/api/bots/{bot_id}/memory/delete", operation_id="deleteBotMemoryFile")
    async def delete_memory_file(
        bot_id: str, body: BotMemoryDelete, user: User = Depends(actor),
    ) -> BotMemoryDeleted:
        return await memory.delete(user, bot_id, body)

    @router.post("/api/bots/{bot_id}/control", operation_id="controlBot")
    async def control(bot_id: str, body: BotControl, user: User = Depends(actor)) -> BotSummary:
        return await bots.control(user, bot_id, body)

    @router.get("/api/bots/{bot_id}/sharing", operation_id="getBotSharing")
    async def sharing(bot_id: str, user: User = Depends(actor)) -> BotSharing:
        return await bots.sharing(user, bot_id)

    @router.put("/api/bots/{bot_id}/members", operation_id="setBotMember")
    async def set_member(bot_id: str, body: BotMemberEdit, user: User = Depends(actor)) -> BotSharing:
        return await bots.set_member(user, bot_id, body)

    @router.post("/api/bots/{bot_id}/members/remove", operation_id="removeBotMember")
    async def remove_member(bot_id: str, body: BotMemberRemove, user: User = Depends(actor)) -> BotSharing:
        return await bots.remove_member(user, bot_id, body)

    @router.get("/api/bots/{bot_id}/connections", operation_id="listBotConnections")
    async def connections(bot_id: str, response: Response, user: User = Depends(actor)) -> BotConnections:
        response.headers["Cache-Control"] = "no-store"
        return await resources.list(user, bot_id)

    @router.post("/api/bots/{bot_id}/connections", operation_id="addBotConnection")
    async def add_connection(
        bot_id: str, body: BotConnectionAdd, user: User = Depends(actor),
    ) -> BotConnectionAccess:
        return await resources.add(user, bot_id, body)

    @router.post("/api/bots/{bot_id}/connections/personal", operation_id="givePersonalBotConnection")
    async def give_personal_connection(
        bot_id: str, body: BotPersonalConnectionGrant, user: User = Depends(actor),
    ) -> BotConnectionAccess:
        return await resources.give_personal(user, bot_id, body)

    @router.post("/api/bots/{bot_id}/sessions/{session_id}/turns/{turn_id}/account", operation_id="decideBotAccountRequest")
    async def decide_account_request(bot_id: str, session_id: str, turn_id: str, body: BotAccountDecision,
                                     user: User = Depends(actor)) -> BotAccountResolution:
        return await decide_account(runtime.database, user, bot_id, session_id, turn_id, body)

    @router.post("/api/bots/{bot_id}/connections/{grant_id}/revoke", operation_id="revokeBotConnection")
    async def revoke_connection(
        bot_id: str, grant_id: str, body: BotConnectionRevoke, user: User = Depends(actor),
    ) -> BotConnectionRemoved:
        return await resources.revoke(user, bot_id, grant_id, body)

    return router
