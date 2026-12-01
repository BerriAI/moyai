"""Real bot admission and Harness storage; actual model proof is separate."""

import asyncio
from dataclasses import replace

import pytest
from opentelemetry.trace import get_tracer
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import ToolDefinition
from pydantic_ai_harness import Memory
from test_bot_execution import active_bot
from test_bots import create
from test_delegated_sessions import finish

from moyai.bot_contracts import BotControl
from moyai.bot_memory import BOT_SHARED_MEMORY_GUIDANCE, BotAwareMemory, BotMemoryStore
from moyai.bot_memory_files import FILE_TOOLS, FLAT_TOOLS, BotMemoryFiles
from moyai.bot_memory_library import BotMemoryLibrary


def context(prepared, call="save"):
    return RunContext(
        deps=prepared.scope, model=TestModel(), usage=RunUsage(),
        run_id=prepared.scope.root_run_id, tool_call_id=call, tracer=get_tracer(__name__),
    )


async def call(files, ctx, name, **arguments):
    return await files.tools.tools["bot_memory_" + name].function(ctx, **arguments)


async def test_exact_json_path_survives_correction_restart_and_human_library_reads(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    files = BotMemoryFiles(runtime.database, runtime.stores)
    path = "customers/cedar-labs.json"
    first = await call(
        files, context(prepared), "write", path=path, content='{"implementation":"built"}', expected_version=None,
    )
    read = await call(files, context(prepared, "read"), "read", path=path)
    assert read.version == first.version and read.path == path
    corrected = await call(
        files, context(prepared, "correct"), "write", path=path,
        content='{"implementation":"unverified","release":"unknown"}', expected_version=read.version,
    )
    assert corrected.version != first.version
    assert (await call(files, context(prepared), "list", prefix="customers/")).paths == [path]
    matches = await call(files, context(prepared), "search", query="unverified")
    assert [match.path for match in matches.matches] == [path]
    library = BotMemoryLibrary(runtime.database, runtime.stores)
    listing = await library.listing(actor, bot.id)
    assert listing.paths == [path]
    assert (await library.read(actor, bot.id, path, listing.scope_id)).version == corrected.version
    await finish(runtime, prepared, "Saved.")
    current = await runtime.database.bots.read(actor, bot.id)
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=current.revision, action="restart"))
    _, restarted = await active_bot(runtime, actor, bot.id, key="restart")
    after = await call(files, context(restarted), "read", path=path)
    assert after.content == '{"implementation":"unverified","release":"unknown"}'
    assert after.version == corrected.version and not after.truncated
    await finish(runtime, restarted, "Read.")
    other = (await create(runtime, actor, key="other")).bot
    _, unrelated = await active_bot(runtime, actor, other.id)
    assert await call(files, context(unrelated), "read", path=path) is None
    assert (await call(files, context(unrelated), "list")).paths == []


async def test_version_conflicts_and_retries_cannot_erase_newer_content(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    files, ctx, path = BotMemoryFiles(runtime.database, runtime.stores), context(prepared), "state/inbox.json"
    first = await call(files, ctx, "write", path=path, content="one", expected_version=None)
    replay = await call(files, ctx, "write", path=path, content="one", expected_version=None)
    assert replay.version == first.version and replay.replayed
    with pytest.raises(ToolFailed, match="changed"):
        await call(files, ctx, "write", path=path, content="different", expected_version=None)
    competing = await asyncio.gather(*(
        call(files, context(prepared, name), "write", path=path, content=name, expected_version=first.version)
        for name in ("two", "three")
    ), return_exceptions=True)
    assert sum(isinstance(result, ToolFailed) for result in competing) == 1
    current = await call(files, ctx, "read", path=path)
    removed = await call(files, context(prepared, "delete"), "delete", path=path, expected_version=current.version)
    assert removed.existed
    recreated = await call(files, context(prepared, "recreate"), "write", path=path, content="new", expected_version=None)
    assert (await call(
        files, context(prepared, "delete"), "delete", path=path, expected_version=current.version,
    )).replayed
    assert (await call(files, ctx, "read", path=path)).version == recreated.version


@pytest.mark.parametrize("path", ["/outside.json", "../outside.json", "a/../../outside", "a\\outside", "a//b", "a/\x00x"])
async def test_path_escape_and_invalid_segments_never_write(runtime, actor, path):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    files = BotMemoryFiles(runtime.database, runtime.stores)
    with pytest.raises(ToolFailed):
        await call(files, context(prepared), "write", path=path, content="bad", expected_version=None)
    assert (await call(files, context(prepared), "list")).paths == []


async def test_pause_revokes_all_file_operations_and_replays(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    files, ctx, path = BotMemoryFiles(runtime.database, runtime.stores), context(prepared), "customers/cedar.json"
    saved = await call(files, ctx, "write", path=path, content="private", expected_version=None)
    current = await runtime.database.bots.read(actor, bot.id)
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=current.revision, action="pause"))
    for name, arguments in (
        ("list", {}), ("read", {"path": path}), ("search", {"query": "private"}),
        ("write", {"path": path, "content": "private", "expected_version": None}),
        ("delete", {"path": path, "expected_version": saved.version}),
    ):
        with pytest.raises(PermissionError):
            await call(files, ctx, name, **arguments)


async def test_nested_files_do_not_break_older_sdk_flat_search_or_main_notebook(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    files, ctx = BotMemoryFiles(runtime.database, runtime.stores), context(prepared)
    for i, path in enumerate(["MEMORY.md", "preferences.md", "profile.json", "customers/cedar.json"]):
        await call(files, context(prepared, str(i)), "write", path=path, content="Friday review", expected_version=None)
    legacy = Memory(store=BotMemoryStore(runtime.database, runtime.stores.memory, prepared.scope),
                    namespace=prepared.scope.memory_namespace)
    resolved = await legacy.for_run(ctx)
    result = await resolved._search_memory(ctx, "Friday")
    assert {match["file"] for match in result["matches"]} == {"MEMORY.md", "preferences.md"}
    assert result["truncated"]
    main, paths, _, error = await resolved._load_snapshot(ctx)
    assert main.content == "Friday review" and paths == ["preferences.md"] and error is None
    assert len((await call(files, ctx, "search", query="Friday")).matches) == 4
    with pytest.raises(ToolFailed, match="MEMORY.md"):
        await call(files, ctx, "delete", path="MEMORY.md", expected_version=main.version)


async def test_file_tools_are_bot_only_and_schema_requires_reviewed_version(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    files, ctx = BotMemoryFiles(runtime.database, runtime.stores), context(prepared)
    all_tools = [ToolDefinition(name=name) for name in FILE_TOOLS | FLAT_TOOLS | {"normal"}]
    assert {tool.name for tool in await files.prepare_tools(ctx, all_tools)} == FILE_TOOLS | {"normal"}
    personal = replace(ctx, deps=replace(ctx.deps, bot=None))
    assert {tool.name for tool in await files.prepare_tools(personal, all_tools)} == FLAT_TOOLS | {"normal"}
    with pytest.raises(ToolFailed, match="bot authority"):
        await call(files, personal, "list")
    definitions = await files.tools.get_tools(ctx)
    assert "expected_version" in definitions["bot_memory_write"].tool_def.parameters_json_schema["required"]
    assert "expected_version" in definitions["bot_memory_delete"].tool_def.parameters_json_schema["required"]


async def test_prior_workflows_keep_flat_tools_and_matching_guidance(runtime, actor, monkeypatch):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    files, ctx = BotMemoryFiles(runtime.database, runtime.stores), context(prepared)
    monkeypatch.setattr("moyai.bot_memory.workflow.in_workflow", lambda: True)
    monkeypatch.setattr("moyai.bot_memory.workflow.patched", lambda _name: False)
    definitions = [ToolDefinition(name=name) for name in FILE_TOOLS | FLAT_TOOLS]
    assert {tool.name for tool in await files.prepare_tools(ctx, definitions)} == FLAT_TOOLS
    memory = BotAwareMemory(store=BotMemoryStore(runtime.database, runtime.stores.memory, prepared.scope),
                            namespace=prepared.scope.memory_namespace)
    assert (await memory.for_run(ctx)).guidance == BOT_SHARED_MEMORY_GUIDANCE
