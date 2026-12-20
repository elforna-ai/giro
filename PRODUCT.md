# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
One courier (the owner) working alone, using an iPhone mounted on a dashboard or windscreen holder in the van, often in direct sunlight. Glances at the screen while driving; touches it at stops. 70–110 stops a day.

## Product Purpose
Giro replaces a paid route-planner subscription (Spoke, formerly Circuit; 20+ €/month for about five years). It lets the courier enter the day's stops, computes the fastest order that respects time windows, starting from and returning to the branch depot, and tracks delivery status through the day. Success: a full working day runs on Giro at zero monthly cost, with no lost data.

## Positioning
Built for one person's real workflow, free to run, data stays on the phone. No accounts, no subscription, no fleet features.

## Operating Context
- Installed as a PWA from Safari on iPhone (no Mac available, so no native app for now).
- Morning: types addresses (picks from suggestions), sometimes dictates or scans labels; adds notes and photos so the right package is found in the van.
- During the route: marks delivered / not delivered / picked up / not picked up, sometimes out of order without changing the plan; can restart the plan from any remaining stop.
- Navigation hands off to Apple Maps, Google Maps or Waze (in-app navigation is a later phase).
- Managers sometimes ask about old deliveries: history must be searchable for at least a year.

## Capabilities and Constraints
- Stop fields: address, type (consegna/ritiro), packages, arrival window (dalle/alle), order (prima/automatico/ultima), stop duration, notes, unlimited photos.
- Free services only: Photon geocoding, OSRM public routing (100-point limit per request), OpenFreeMap tiles. These can be slow or briefly unavailable.
- Optimizer runs on the phone in a Web Worker.
- Data in IndexedDB; JSON backup export/import.
- Hosting: GitHub Pages (repo elforna-ai/giro).

## Brand Commitments
Name: Giro. UI language: Italian. The owner asked for an Apple-native feel: modern, glass effects (Liquid Glass style), "moderno e all'avanguardia".

## Evidence on Hand
Spoke screenshots shared in conversation (not stored in repo). No logos or brand assets beyond the generated app icon in icons/.

## Product Principles
1. Readable at a glance from a holder in sunlight: the next action is always obvious.
2. Never lose the plan: status changes don't reshuffle the route unless asked.
3. Works when free services hiccup: fall back, retry, say so plainly.
4. Nothing to pay, nothing to sign up for, nothing leaves the phone except addresses sent to map services.

## Accessibility & Inclusion
Large touch targets (used with gloves or one hand at stops), high contrast for outdoor light, respects reduced motion and reduced transparency.
