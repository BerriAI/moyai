"""Application input/ownership regressions; live browser/Modal proof is separate."""
import io

from PIL import Image

from moyai.contracts import NewMessage, NewSession
from moyai.models import new_id


def image_bytes():
    stream = io.BytesIO()
    Image.new("RGB", (24, 24), "#44aaee").save(stream, format="PNG")
    return stream.getvalue()


async def finished_computer(runtime, actor, *, visibility="private"):
    session = await runtime.database.create_session(actor, NewSession(visibility=visibility))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(prompt="Set up", request_key=new_id()))
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    await runtime.database.save_workspace_reference(prepared.scope, {"provider": "modal", "id": "scoped-computer"})
    await runtime.database.stopped(turn.id)
    return session
