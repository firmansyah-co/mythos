# Connecting an AI agent (MCP)

Back to the [README](../../README.md).

The server answers the Model Context Protocol at `/mcp`. Create an access token in the
workbench (Settings → Account → Access tokens), then in Claude Code:

```bash
claude mcp add --transport http mythos http://localhost:8080/mcp \
  --header "Authorization: Bearer mythos_pat_..."
```

The agent then has a tool for every route: projects, field I/O configuration and status, tag
values with their quality, modules, HMI screens, data types, faceplates, and accounts. It acts
with the token owner's role: a tool the role does not allow answers 403. It refuses requests
whose `Origin` is a web page on another host.

## Fewer tokens: steps and the short list

Two tools run several tools in one call. `read_steps` takes only tools marked read only;
`run_steps` takes any. A step may take an argument from an earlier step's answer, and its
`select` makes its answer carry only the values named, so what the agent does not need never
reaches it.

An MCP client keeps the whole of `tools/list` before it does anything. For a client where that
is too much, connect to `/mcp/short` instead: the same server, the same token, the same tools,
with a `tools/list` of four.

```bash
claude mcp add --transport http mythos http://localhost:8080/mcp/short \
  --header "Authorization: Bearer mythos_pat_..."
```

| Tool | What it does |
|---|---|
| `find_tools` | Lists every tool's name, title and whether it is marked read only; with `words` (at most 16), the tools whose name, title or description holds every one, as part of a longer word too. |
| `describe_tools` | Gives each named tool (at most 128 in a call) as `/mcp` lists it: description, argument schema, annotations. |
| `read_steps`, `run_steps` | Run the tools found, one or several in a call. |

A tool's description says what its answer means and what must not be read into it. At the
short list the agent has it only after it asks: the server tells it to (`initialize`, and both
tools' descriptions), and nothing makes it. Use `/mcp` where that is not enough.

### The form of an answer

The result of a tool that has a route is `{status, body}`: the HTTP status the route answered,
and its answer. It is `{status, error}` when the answer could not be read whole, and words only
(no structured result) when the call was refused before anything was sent. Some tools also give an `outputSchema`, so that
a step's `select`, or a pointer a later step takes its argument by, can be written before the
tool was ever called, and a client that makes typed calls from the list has the type. Of the
core: `get_health`, `list_tags`, `get_tag`, `read_tag_values`, `list_projects`,
`get_active_project`, `get_project`, `get_io_status`, `list_runtimes`, `read_steps` and
`run_steps`. Of the service modules: `list_screens` (HMI), `list_logic_programs` (logic) and
`list_data_blocks` (data).

For a tool that has a route, the schema says the form of `body` when the status is 2xx; for
the two step tools, the form of the list of steps they answer. A result is given whatever the route
answered, and a client may check every result against the schema, the ones marked `isError`
too (the MCP TypeScript SDK does). So a refusal (`status` 300 or more, `body` the route's
reason) and an answer that could not be read whole (`error`) are of the form as well, and such
a client is left with the route's reason. The other tools say their answer in their
description, in words. A service module says the form of what a route answers in the route's
declaration (`answer`, a JSON Schema of the 2xx body), and the server gives it as the tool's
`outputSchema` in the same result form. It is given only when a client can compile it: a
client compiles every tool's form when it lists the tools, and one it cannot compile fails the
listing whole. So a module's form is of these keywords only, each of its kind, and every schema
in it an object: `type`, `enum`, `const`, `minimum`, `maximum`, `minItems`, `maxItems`,
`minLength`, `maxLength`, `required`, `properties`, `items`, `additionalProperties`, `anyOf`,
`oneOf`, `allOf`, `title`, `description`. Nothing that refers elsewhere (`$ref`, `$defs`, `$id`):
the form sits inside the result's form, where a reference to its own root would not resolve.
Any other form is left out with a warning in the server's log, and the tool is listed without
one.

## What is a tool

Every route of the HTTP API is a tool, or is listed in `NOT_TOOLS` in
[`crates/mythos-core/src/mcp.rs`](../../crates/mythos-core/src/mcp.rs) with the reason it cannot
be one (the telemetry stream, static files). A test reads the router and fails on a route that is
neither. Each route a service module declares (HMI, logic, discovery) is a tool of its own,
listed by `tools/list` of `/mcp`.

An argument that is the path of another route is refused before anything is sent. The API
takes `/api/v1/projects/active` to the route of the active project, so `get_project` asked for
the id `active` is told so, and that `get_active_project` is the tool for it; likewise
`get_tag` for the URI `values`, and `remove_module` for `install`, `install-url` and `rescan`.
