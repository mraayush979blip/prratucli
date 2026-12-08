# Pratu OS (Pratuai Linux)

A Linux practice terminal that runs entirely in the browser. Made by [Aayush Sharma](https://itsaayushsharma.vercel.app).

Live (after deployment): https://pratu.levelonedev.tech/

It is a simulator, not a real Linux system. Files and users live in memory and are erased on refresh. Network, `apt` and process output is sample data.

## Run locally

    python3 -m http.server 8000

Plain HTML, CSS and JavaScript. No build step.

| File | What it does |
| --- | --- |
| `index.html` | Login screen, desktop, windows and lessons |
| `shell.js` | The simulated shell |
