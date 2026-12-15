# Privacy policy

Last updated 2026-12-15.

The Agentropy plugin is five Markdown instruction files (skills) that an AI agent follows to build agents with the Agentropy framework, deploy and operate a host, integrate over A2A, and contribute to the repository. This policy covers that plugin, not software you build or run with the framework: a host you deploy handles whatever data you give it, under your control. The plugin has no server, account, MCP server or hook, and its maintainer operates no service that receives your data.

## What the plugin collects

Nothing. The plugin does not collect, store, transmit or sell personal data, and it contains no analytics, telemetry or tracking. It makes no network requests of its own. The skills tell the agent to work inside your checkout of the Agentropy repository: to read its code and documents and to run the repository's own build, test, image and deployment commands on your machine or cluster, when you ask for that. The plugin contains no script of its own.

## Where your data goes

- **Your project.** What the agent writes stays in your own files, in your own repository or folder. What you do with those files is your decision.
- **Your agent.** The agent that runs the skills (Claude Code, Codex, GitHub Copilot or another) sends the text it reads, including the skill text and your files, to its own model provider. That processing is governed by the privacy policy and settings of that product and your account with it, not by this plugin.
- **Support requests.** If you open an issue on the project's GitHub repository, GitHub stores it under GitHub's privacy statement and the maintainer reads it. Do not put secrets, credentials or personal data in an issue.

## Retention and your controls

The plugin keeps nothing of its own, so there is nothing to retain or delete on its side. To remove what it wrote, delete those files from your project. Removing the plugin leaves them in place.

## Children

The plugin is a developer tool and is not directed at children under 13.

## Changes and contact

Changes to this policy are made in this file and recorded in the repository's history. Questions go to [the issue tracker](https://github.com/bassemZohdy/agentropy/issues).
