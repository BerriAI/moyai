import { Kind, parse, print, type SelectionSetNode, type ValueNode } from "graphql"
import { GitHubRepoName } from "@moyai/shared"

interface Fields { [name: string]: true | Fields }

function fields(scalars: string, children: Fields = {}): Fields {
  return { ...Object.fromEntries(scalars.split(" ").map(name => [name, true])), ...children }
}

function connection(nodes: Fields): Fields {
  return fields("totalCount", {
    nodes, edges: { cursor: true, node: nodes },
    pageInfo: fields("hasNextPage hasPreviousPage startCursor endCursor"),
  })
}

// Keep references to other repositories and actors terminal. The CLI needs their
// display metadata, never access to their repositories, memberships or history.
const actor = fields("id login name databaseId")
const reactionGroups = fields("content", { users: fields("totalCount") })
const comments = connection(fields(
  "id databaseId body createdAt updatedAt url authorAssociation includesCreatedEdit isMinimized minimizedReason viewerDidAuthor path line diffHunk",
  { author: actor, reactionGroups },
))
const contexts = connection(fields(
  "context state targetUrl createdAt description name status conclusion startedAt completedAt detailsUrl",
  { checkSuite: { workflowRun: { workflow: fields("name") } } },
))
const pullRequest = fields(
  "id number title state url body isDraft isCrossRepository createdAt updatedAt closedAt mergedAt headRefName baseRefName " +
  "headRefOid baseRefOid mergeable mergeStateStatus maintainerCanModify additions deletions changedFiles reviewDecision",
  {
    author: actor, headRepositoryOwner: actor, headRepository: fields("id name nameWithOwner"),
    autoMergeRequest: fields("authorEmail commitBody commitHeadline mergeMethod enabledAt", { enabledBy: actor }),
    reviewRequests: connection({ requestedReviewer: fields("login name slug", { organization: fields("login") }) }),
    reviews: connection(fields("id authorAssociation submittedAt body state", { author: actor, commit: fields("oid"), reactionGroups })),
    reviewThreads: connection(fields("id isResolved isOutdated path line originalLine startLine diffSide", { comments })),
    commits: connection({ commit: fields("oid", { statusCheckRollup: { contexts } }) }),
    assignees: connection(actor), labels: connection(fields("id name description color")),
    milestone: fields("number title description dueOn"), comments, reactionGroups,
  },
)
const roots: Fields = {
  repository: fields("id name nameWithOwner url description isPrivate isArchived", {
    owner: fields("login"), defaultBranchRef: fields("name"), pullRequest, pullRequests: connection(pullRequest),
  }),
  viewer: fields("login"),
  rateLimit: fields("limit cost remaining resetAt used nodeCount"),
}

/** Only the sandbox CLI uses this policy. Server-authored MCP documents take a separate path. */
export function relayGraphql(body: Uint8Array | undefined, repositories: string[]): { repository: string; body: string } | undefined {
  if (!body?.length || body.length > 128 * 1024 || !repositories.length) return
  try {
    const { query, variables, operationName } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))
    if (typeof query !== "string" || (variables != null && (typeof variables !== "object" || Array.isArray(variables)))) return
    const document = parse(query, { noLocation: true, maxTokens: 4096 })
    const fragments = new Map<string, SelectionSetNode>()
    let operation
    for (const def of document.definitions) {
      if (def.kind === Kind.FRAGMENT_DEFINITION && !def.directives?.length && !fragments.has(def.name.value)) {
        fragments.set(def.name.value, def.selectionSet)
      } else if (def.kind === Kind.OPERATION_DEFINITION && !operation && def.operation === "query" && !def.directives?.length) {
        operation = def
      } else return
    }
    if (!operation || (operationName != null && operationName !== operation.name?.value)) return

    // Check each spread in its actual parent context and bound fragment expansion.
    let remaining = 4096
    function allowed(set: SelectionSetNode, scope: Fields, depth = 0): boolean {
      if (depth > 24) return false
      return set.selections.every(item => {
        if (--remaining < 0 || item.directives?.length) return false
        if (item.kind === Kind.INLINE_FRAGMENT) return allowed(item.selectionSet, scope, depth + 1)
        if (item.kind === Kind.FRAGMENT_SPREAD) {
          const fragment = fragments.get(item.name.value)
          return !!fragment && allowed(fragment, scope, depth + 1)
        }
        const name = item.name.value
        if (name === "__typename") return !item.selectionSet
        if (!Object.hasOwn(scope, name)) return false
        const child = scope[name]
        return child === true ? !item.selectionSet : !!item.selectionSet && allowed(item.selectionSet, child, depth + 1)
      })
    }

    function value(node?: ValueNode): unknown {
      if (node?.kind === Kind.STRING) return node.value
      if (node?.kind === Kind.VARIABLE && variables && Object.hasOwn(variables, node.name.value)) return variables[node.name.value]
    }
    let repository: string | undefined
    for (const item of operation.selectionSet.selections) {
      if (item.kind !== Kind.FIELD || item.directives?.length || !item.selectionSet) return
      const name = item.name.value
      const scope = roots[name]
      if (!Object.hasOwn(roots, name) || scope === true || !allowed(item.selectionSet, scope)) return
      if (name !== "repository") continue
      if (repository || item.arguments?.length !== 2) return
      const owner = value(item.arguments.find(arg => arg.name.value === "owner")?.value)
      const repo = value(item.arguments.find(arg => arg.name.value === "name")?.value)
      if (typeof owner !== "string" || typeof repo !== "string") return
      repository = `${owner}/${repo}`
      if (!GitHubRepoName.safeParse(repository).success || !repositories.includes(repository.toLowerCase())) return
    }
    // Identity and rate-limit queries still use a repository-bound credential.
    return { repository: repository ?? repositories[0]!, body: JSON.stringify({ query: print(document), variables }) }
  } catch {
    return
  }
}
