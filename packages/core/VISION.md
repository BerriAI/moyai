# Vision

`@moyai/core` runs one agent turn. It picks a harness, connects it to the LiteLLM gateway, streams the events and runs your hooks. It works on its own, with no server.

It holds only what every turn needs, wherever it runs. If something could differ between teams, it does not belong here.
