# Pi extensions

Install all three with `pi install git:github.com/SeanTAllen/pi`. Tested with Pi 1.12.0 on Linux.

- `subagent` starts a child with fresh or forked history.
- `background` runs a shell command. Use `tasks` to list, inspect or cancel either kind of work. Pi cancels running tasks when you quit.
- `/zulip` connects this conversation to its bot. The agent can use the `zulip` tool. Set up Python 3 and the [Zulip skill](https://github.com/SeanTAllen/agent-skills/tree/main/skills/zulip) first.

Children share your working directory. A tool selection does not isolate the filesystem.

test
