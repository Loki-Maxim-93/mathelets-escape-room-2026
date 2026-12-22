# LOCKDOWN // Escape Room Terminal

A mobile-first **Neo-Brutalist** escape room web application featuring a bold red-and-black aesthetic, an Admin Access dashboard for managing teams, and a phone-optimized numeric keypad terminal for players.

## Features

- **Unified Login Page**: Single login screen for both the Admin (Game Master) and individual Teams.
- **Admin Access Page**:
  - Set the **Number of Teams** (`1`–`30`).
  - Configure each team's **Name**, **Colour** (preset swatches + custom picker), **Escape Code** (`0–9`), and **Team Login Credentials** (`Login ID` & `Password`).
  - Live room status dashboard synced in real time via Server-Sent Events (SSE).
  - **Reset Team** and **Reset All Teams** buttons to reset any team back to its initial fresh state (`idle`) after either a wrong code or an escape.
  - Update Admin username and password from inside the Admin dashboard.
- **Team Escape Terminal (Phone-First)**:
  - Displays the team's configured **Name** and **Colour**, a blank **Code Box**, and a touch-friendly **On-Screen Keypad**.
  - **Incorrect Code**: Turns the UI **red** and displays `try again` inline (no popup).
  - **Correct Code**: Triggers a fullscreen **green** popup filling the entire screen with **`You have escaped`**.
  - Real-time reset: When the Admin clicks Reset, connected team phones immediately return to their initial blank state.

## Getting Started

```bash
npm start
```

The server starts on port `3000` by default (`http://localhost:3000`) and prints your local network IP URLs so phones on the same Wi-Fi network can connect directly.

### Default Admin Credentials

- **Username**: `admin`
- **Password**: `escape-admin`

*(You can override these via `ADMIN_USER` and `ADMIN_PASS` environment variables on first run, or change them inside the Admin Access page via **CREDENTIALS**.)*

## Running Tests

```bash
npm test
```
