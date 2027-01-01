# Vision

`@moyai/durable` is the server that makes a turn safe. It adds sessions and a queue, an isolated sandbox, credentials, crash recovery, the event log and the plugin host.

It holds only what keeps a turn safe or stops it being lost. Product features live in apps and plugins on top of it.
