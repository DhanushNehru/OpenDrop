# Contributing to OpenDrop

Thanks for your interest in contributing to OpenDrop. This guide explains the basic steps to get started.

## Before you start

- Check the [Issues](https://github.com/DhanushNehru/OpenDrop/issues) section for things to work on.
- If you are a first-time contributor, look for issues labeled `good first issue` or just pick an issue you understand and leave a comment before you start.
- If you want to work on something new, open an issue first so everyone is on the same page.

## 1. Fork and clone

1. Fork this repository to your GitHub account.
2. Clone your fork:

```bash
git clone https://github.com/<your-username>/OpenDrop.git
cd OpenDrop
```

3. Add the original repo as `upstream` (optional but helpful):

```bash
git remote add upstream https://github.com/DhanushNehru/OpenDrop.git
```

## 2. Create a branch

Create a new branch for your change:

```bash
git checkout -b your-branch-name
```

Use a short name that describes the work, for example `fix-readme-typo` or `add-contributing-guide`.

## 3. Set up and run locally

### Prerequisites

- Node.js 16+ and npm
- Python 3 (to serve the frontend locally)

### Install server dependencies

```bash
cd server
npm install
```

### Run the signaling server

```bash
cd server
node index.js
```

### Serve the frontend (in another terminal)

```bash
cd client
python3 -m http.server 8080
```

Then open `http://localhost:8080` in your browser. For local development, set `SIGNALING_URL` in `client/main.js` to `ws://localhost:3000` and revert that change before opening a pull request.

## 4. Run tests

Run the tests from the `server` folder:

```bash
cd server
npx vitest run
```

You can also use:

```bash
cd server
npm test
```

Please run the tests before you open a pull request.

## 5. Commit your changes

Make small, clear commits:

```bash
git add .
git commit -m "Short description of your change"
```

## 6. Push and open a pull request

1. Push your branch to your fork:

```bash
git push origin your-branch-name
```

2. Open a pull request to the `main` branch of `DhanushNehru/OpenDrop`.
3. In the PR description, explain what you changed and why.
4. If your PR fixes an issue, include `Closes #<issue-number>` in the description.

## Questions

If you are stuck, feel free to ask in the issue you are working on. We are happy to help.
