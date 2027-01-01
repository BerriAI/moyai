# Vision

The server is the control plane: the API, sessions and the turn loop, sandboxes, credentials and the plugin host.

It is the one place that decides who may run what, and where. It should get smaller: what keeps a turn safe moves into `@moyai/durable`, and features become plugins on the public API.
