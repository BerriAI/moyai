# Vision

Shared holds the contracts that more than one package reads: the schemas, the protocol between the server and the runner, and the built-in harness catalog.

It imports nothing else in this repo. If only one package needs something, it stays in that package.
