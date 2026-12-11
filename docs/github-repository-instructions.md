# Load AGENTS.md before a repository task

An administrator can enable **Settings → Admin settings → Workspace features → Load GitHub repository instructions**. New repository tasks then read the root `AGENTS.md` from the default branch through GitHub MCP before the task’s first model request. The switch starts off.

## Set up a repository

1. Connect the organization’s GitHub App in **Admin settings** and select the repository you want to work on. Its installation needs permission to read repository contents. Existing repository-scoped GitHub connections work with the switch.
2. Commit `AGENTS.md` at the root of the repository’s default branch. For example, a frontend project might use this file.

   ```markdown
   # Frontend work
   Read docs/components.md before changing a component.
   Include the affected component name in your summary.
   ```

3. Choose that repository connection for a chat. To use it for subsequent chats, select it under **Settings → General preferences → Connections**. Start a task such as “Which guide should I read before changing the date picker?” The answer should name `docs/components.md`. The task prompt can omit any mention of `AGENTS.md`.

## Use GitHub MCP through a LiteLLM Gateway

On a Moyai installation that supports administrator-managed shared MCP connections, an administrator can bind a connection to one repository.

1. On the gateway, expose GitHub MCP’s `get_file_contents` for a credential scoped to the intended audience and repository. A shared connection uses that credential for all authorized users who select it. GitHub MCP must return its read-only tool annotation and its text-file result.
2. In Moyai, open **Settings → Admin settings → Add MCP connection**. Enter the Streamable HTTP endpoint, such as `https://gateway.example.com/mcp/github` for a gateway server named `github`, and its bearer token. Select **Share with workspace members** and **Read only**. Enter `owner/repository` in **GitHub repository for AGENTS.md**. Use **Check connection** to find the exact **GitHub file read tool** name. For a gateway server named `github`, the name in the tested setup was `github-get_file_contents`.
3. Enable the workspace switch and select this connection for the task. For a public example, bind `BerriAI/moyai` and ask “Which two guides should I read before editing the frontend?” Its `AGENTS.md` names `.agents/skills/moyai-ui/SKILL.md` and `docs/shadcn-ui.md`.

## Behavior

A task with no repository-bound connection starts normally. Selecting several repository-bound connections asks the user to select one. If the required read fails, Moyai stops before sending the task to the model. Check the connection, tool permissions and default-branch file, then submit the task again. The file must be nonempty UTF-8 text, at most 64 KiB. Existing tool permissions and approvals still apply to the work described by the file.

The personal account or team catalog in a Gateway-only sign-in does not identify a task repository. This example uses an organization GitHub repository connection or an explicitly bound shared MCP connection. Selecting a personal gateway alone does not activate a file read.

For the infrastructure in a Lambda installation, see the [Helm high-availability guide](../charts/moyai/docs/high-availability.md) and the [Lambda guest values example](../charts/moyai/examples/lambda-guest.yaml).
