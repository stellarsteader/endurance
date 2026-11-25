<p align="center">
  <img src="docs/assets/endurance-banner.png" width="960" alt="A modular ring spacecraft inspired by Interstellar's Endurance above a sunlit planetary horizon" />
</p>

<h1 align="center">ENDURANCE</h1>
<p align="center">A private chat workspace and harness for your own models.</p>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-000000?style=flat&amp;logo=typescript&amp;logoColor=white" height="20" alt="TypeScript" title="TypeScript" />&nbsp;
  <img src="https://img.shields.io/badge/React-000000?style=flat&amp;logo=react&amp;logoColor=white" height="20" alt="React" title="React" />&nbsp;
  <img src="https://img.shields.io/badge/Electron-000000?style=flat&amp;logo=electron&amp;logoColor=white" height="20" alt="Electron" title="Electron" />&nbsp;
  <img src="https://img.shields.io/badge/Tailwind%20CSS-000000?style=flat&amp;logo=tailwindcss&amp;logoColor=white" height="20" alt="Tailwind CSS" title="Tailwind CSS" />&nbsp;
  <img src="https://img.shields.io/badge/Vite-000000?style=flat&amp;logo=vite&amp;logoColor=white" height="20" alt="Vite" title="Vite" />&nbsp;
  <img src="https://img.shields.io/badge/SQLite-000000?style=flat&amp;logo=sqlite&amp;logoColor=white" height="20" alt="SQLite" title="SQLite" />&nbsp;
  <img src="https://img.shields.io/badge/Python-000000?style=flat&amp;logo=python&amp;logoColor=white" height="20" alt="Python" title="Python" />&nbsp;
</p>

ENDURANCE is an agent harness and chat app built for self-hosted models, including small ones down to 1B parameters. It runs on macOS, Windows and Linux. Connect the runtime that hosts your models, such as Ollama, LM Studio, llama.cpp or vLLM, on your computer or on a server you operate. Your models can then work in project folders, use tools and search the web. Chats and projects stay on your computer, encrypted.

## What it does

- **Chat with your own models.** Use a runtime on your computer or on any server you can reach, and pick the model per chat.
- **Models.** Set each model's name, context length, thinking and sampling.
- **Projects.** Organize chats around the folders they work in. Every chat in a project shares its folders, instructions and permissions.
- **Agent.** Works directly in your project, from code exploration to test runs, with every change tracked as a reviewable, reversible diff.
- **Plans and to-dos.** The agent proposes a plan for you to approve and keeps a to-do list as it works. Turn on Plan first to make it plan before changing anything.
- **Questions.** When a decision is yours to make, the agent asks and offers options, as single or multiple choice.
- **Subagents.** Large tasks are split among subagents, each working in a fresh context. Explorers only read, and workers change only the files they are given.
- **Skills.** Add skill folders in Library; the agent uses one when a request matches it, or when you name it.
- **Web.** With Internet Access on, the model searches the web, reads pages and cites its sources.
- **Attachments.** Images, PDF, Word, Excel, CSV and text files. Scanned pages are read by a vision model you choose, even when the chat model reads only text.
- **Long chats.** A context meter shows how full the model's window is. Older messages are summarized once a chat outgrows it.
- **Your own GPU server.** Deploy the Endurance server manager on your GPU machine and connect it to Endurance. It serves every vLLM model on the machine through one address, at the context length you choose. See `server/README.md`.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
    <img src="docs/assets/architecture-light.svg" width="960" alt="Endurance architecture: the app sends prompts through the main process to the agent harness, which calls local model runtimes or your Orbital server and streams events back to the chat thread" />
  </picture>
</p>

## Download

Get the latest version from [Releases](https://github.com/stellarsteader/endurance/releases/latest).

| System | File |
| --- | --- |
| macOS | `.dmg`, for Apple silicon (`arm64`) or Intel (`x64`) |
| Windows | `.exe` |
| Linux | `.AppImage`, `.deb` or `.rpm` |

Then start a model runtime such as Ollama or LM Studio. Endurance finds local runtimes by itself. Connect any other server with **Add server**.

Endurance updates itself from **Settings → General → Updates**. On Linux, deb and rpm packages update through your package manager.

- [Platforms](docs/platforms.md): what differs on macOS, Windows and Linux, first launch, and Linux setup
- [Building](docs/building.md): build from source, or make your own version

## Security

- **Encrypted history.** Chats and projects are stored encrypted on your computer, with the key in your system keychain.
- **Project access.** In Project settings, set each folder, subfolder or file to Read & write, Read only or No access, and manage the commands the agent may run without asking in one list.
- **Approvals and Internet Access.** Each chat sets how much the agent does without asking, from Ask for approval to Approve for me or Full access. Internet Access turns the web on or off.
- **Sandboxed commands.** Commands run inside your project folders and can change files only where you allowed writing. Windows has no sandbox yet, so there every command asks first.
- **Secrets stay closed.** Files such as `.env` and private keys can be listed but never opened or changed.
- **Content is labelled by source.** Notes the app adds to a chat carry the app's mark, which text from files, web pages or tools cannot carry.

## Development

Use Node 24 LTS (`.nvmrc`) and npm.

```sh
npm ci
npm run dev
```

`npm run dev` updates UI changes in place and restarts the app when main-process or worker code changes. A restart stops a reply in progress. It uses its own profile, `Endurance Dev`, beside the app's data folder. On macOS its history key is "Endurance Dev Safe Storage" in the Keychain, and macOS asks for it until you choose **Always Allow**, and again after the repo moves or Electron is reinstalled.

| Work | Command |
| --- | --- |
| Desktop app with live reload | `npm run dev` |
| Production build | `npm run build` then `npm start` |

To publish a release, see [Releasing](docs/releasing.md).

## Checks

```sh
npm run check        # types and lint
npm run build
npm run test:desktop # smoke tests of the built app
```

The smoke tests drive the built app against a local stand-in server, not a real model, with their own throwaway profiles.

`scripts/fixtures/workspace/` holds sample project folders for trying projects and folder access by hand, including a `private/` folder for No access. Copy it somewhere else first, since an agent with write access changes the files.

## License

Endurance is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE). You may use, modify and share it for noncommercial purposes; commercial use needs a separate license from the copyright holder. Code in `src/harness/vendor`, and the parts of other files marked as derived from it, remain under the [MIT License](src/harness/vendor/LICENSE).
