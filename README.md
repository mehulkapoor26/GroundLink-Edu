# GroundLink Edu

GroundLink Edu is an offline-first classroom and fieldwork hub for study pods, lab cohorts, and STEM fieldwork squads. Peers connect through the same local Wi-Fi network or mobile hotspot; one device runs the Node server and other devices open its local address. Internet access is not required after dependencies are installed.

## Learning tools

- Local study pod messaging, QR invitations, and voice notes synchronized with Socket.IO.
- Live doubt and fieldwork beacons for **DSA & Coding**, **Lab Hardware**, **Fieldwork Checkpoint**, and **Mentor / TA Help**, with Student or TA / Mentor roles, a short note, and optional GPS coordinates.
- Offline beacon outbox and browser `localStorage` cache, with updates shared through `groundlink:sos-alert` and `BroadcastChannel` (`groundlink_nav_channel`).
- STEM Fieldwork Wayfinder with live GPS tracking, smooth compass direction, Haversine distance and bearing, category filtering, turn guidance, and beacon resolution.
- Planned modules for lab check-in and educator oversight.

GPS requires browser location permission. Compass availability depends on the device and browser. Beacons remain available locally when the host or network is unreachable and sync when Socket.IO reconnects.

## Requirements

- Node.js 18 or newer and npm.
- A Wi-Fi router or hotspot that allows clients to communicate with one another.

## Run in development

```sh
npm install
npm run dev
```

Vite serves the interface on port 5173 and proxies API and Socket.IO traffic to Express on port 8000. Open `http://localhost:5173` on the host computer.

## Run the production build

```sh
npm run build
npm start
```

Express serves the built frontend and API on port 8000. Open `http://localhost:8000` on the host computer.

## Local classroom or fieldwork setup

1. Connect the host and learner devices to the same Wi-Fi or hotspot.
2. Find the host's local IPv4 address (`ipconfig` on Windows; `ipconfig getifaddr en0` on many macOS Wi-Fi setups).
3. Start the app and open `http://HOST_IPV4:5173` from other devices in development, or port 8000 for production.
4. Create a study pod or lab cohort, then join from other devices using the displayed code or invite URL.
5. Share doubt beacons or fieldwork checkpoints. Allow location permission when live wayfinding is useful.

If a device cannot reach the page, check that the hotspot permits client-to-client traffic and that devices are on the same subnet. Browser features requiring a secure context may need HTTPS on some devices.

## Health check

```sh
curl http://localhost:8000/api/health
```

The service binds to `0.0.0.0` and uses port `8000` by default. Copy `.env.example` to `.env` to override defaults.
