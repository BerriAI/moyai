# LiteLLM machine

A Moyai machine with LiteLLM already installed and compiled, plus Postgres and Redis.

- **A new session** starts in `/workspace/repositories/BerriAI/litellm` on the newest `main`. If Rust, packages, prices or the database schema changed since the machine was built, the rebuild runs in the background.
- **Before running LiteLLM or its tests**, run `litellm-sync`. It waits for that build and takes seconds if there is nothing to do. Run it again after switching branches, and when a saved session resumes. `litellm-sync <commit>` checks that commit out first.
- **`uv run` and `cargo` use what is already built.** `uv run` doesn't install changed packages here (`UV_NO_SYNC`); `litellm-sync` does.
- **Only the source is saved with a session.** Everything built is in `/opt/litellm` and comes from the image.

`.github/workflows/litellm-machine.yml` builds a new machine when one of those files changes on LiteLLM's `main`, runs `test.sh` on it, and puts its image name on the `litellm-machine` branch. Moyai re-reads that branch every five minutes (`autoSync`).

**Install once, as an admin:** Settings → Organization → Sandboxes → Install from Git, with this repo and the branch `litellm-machine`.

**Start commands need two things.** Moyai skips them if the person has no GitHub or GitLab repositories linked, or if the install has no `runnerBind` key. Then `litellm-sync main` does the same by hand.

**A new file goes into the Rust build?** Add it in both places in `litellm-sync`: `slow` and the `# slow:` line.
