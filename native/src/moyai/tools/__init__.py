from .base import WorkspaceTool
from .coding_clis import CodingClis
from .open_computer_use import OpenComputerUse
from .tool_caller import ToolCaller

__all__ = ["WORKSPACE_TOOLS", "OpenComputerUse", "ToolCaller", "WorkspaceTool"]

WORKSPACE_TOOLS: tuple[WorkspaceTool, ...] = (OpenComputerUse(), CodingClis())
