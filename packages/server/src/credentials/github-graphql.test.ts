import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { relayGraphql } from "./github-graphql.js"

const grants = ["example/first", "example/repo"]
const body = (data: unknown) => Buffer.from(JSON.stringify(data))

describe("GitHub CLI GraphQL relay", () => {
  it("binds the gh pr list query to the repository argument, including aliases and fragments", () => {
    const query = `
      fragment pr on PullRequest {
        number title headRepositoryOwner { id login ... on User { name } } isDraft
      }
      query PullRequestList($owner: String!, $repo: String!, $limit: Int!) {
        r: repository(owner: $owner, name: $repo) {
          pullRequests(first: $limit) {
            totalCount nodes { ...pr } pageInfo { hasNextPage endCursor }
          }
        }
      }`
    const variables = { owner: "Example", repo: "Repo", limit: 30 }
    const result = relayGraphql(body({ query, variables, operationName: "PullRequestList", extra: true }), grants)
    assert.equal(result?.repository, "Example/Repo")
    const forwarded = JSON.parse(result!.body)
    assert.deepEqual(Object.keys(forwarded), ["query", "variables"])
    assert.deepEqual(forwarded.variables, variables)
    assert.match(forwarded.query, /r: repository/)
    assert.equal(relayGraphql(body({ query, variables: { ...variables, repo: "other" } }), grants), undefined)
  })

  it("allows PR metadata, review threads and pagination with a literal repository", () => {
    const query = `{
      repository(name: "repo", owner: "Example") {
        pullRequest(number: 8) {
          number title author { login } headRepository { nameWithOwner }
          reviewThreads(first: 20) {
            nodes { id isResolved comments(first: 5) { nodes { id body author { login } } } }
            pageInfo { endCursor hasNextPage }
          }
        }
      }
      viewer { login }
      rateLimit { remaining resetAt }
    }`
    assert.equal(relayGraphql(body({ query }), grants)?.repository, "Example/repo")
  })

  it("uses the first grant for CLI identity checks and requires a nonempty grant", () => {
    const request = body({ query: "{ viewer { login } rateLimit { cost } }" })
    assert.equal(relayGraphql(request, grants)?.repository, grants[0])
    assert.equal(relayGraphql(request, []), undefined)
  })

  it("rejects unsupported operations, scopes and nested fields before forwarding", () => {
    for (const query of [
      "mutation { viewer { login } }",
      "query A { viewer { login } } query B { viewer { login } }",
      "{ viewer { login email } }",
      "{ viewer { ...Details } } fragment Details on User { repositories(first: 1) { totalCount } }",
      '{ repository(owner: "Example", name: "other") { id } }',
      '{ repository(owner: "Example", name: "repo") { id } second: repository(owner: "Example", name: "first") { id } }',
      '{ repository(owner: "Example", name: "repo") { pullRequest(number: 8) { headRepository { pullRequests { totalCount } } } } }',
      '{ repository(owner: "Example", name: "repo") { owner { login: email } } }',
      'query($repo: String!) { repository(owner: "Example", name: $repo) { id } }',
      "{ viewer { ...A } } fragment A on User { ...A }",
      "{",
    ]) assert.equal(relayGraphql(body({ query }), grants), undefined)
    assert.equal(relayGraphql(body([{ query: "{ viewer { login } }" }]), grants), undefined)
    assert.equal(relayGraphql(undefined, grants), undefined)
  })
})
