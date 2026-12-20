---
name: Giro
description: iOS-native route planner for a courier; Liquid Glass bars and sheets floating over a full-screen map.
colors:
  blue: "#007aff"
  blue-dark: "#0a84ff"
  green: "#34c759"
  green-dark: "#30d158"
  red: "#ff3b30"
  red-dark: "#ff453a"
  orange: "#ff9500"
  purple: "#af52de"
  yellow: "#ffcc00"
  bg: "#f2f2f7"
  bg-dark: "#000000"
  cell: "#ffffff"
  cell-dark: "#1c1c1e"
  label: "#000000"
  label-dark: "#ffffff"
  glass: "rgba(255,255,255,.62)"
  glass-dark: "rgba(30,30,32,.58)"
typography:
  family: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif"
  body: { size: 17px, lineHeight: 1.35, letterSpacing: "-0.01em" }
  large-title: { size: 34px, weight: 700, letterSpacing: "-0.02em" }
  tab-label: { size: 11px, weight: 600 }
  numerals: tabular-nums
rounded:
  panel: 30px
  tabs: 31px
  button: 25px
  cell-group: 18px
  number-tile: 16px
spacing:
  screen-inset: 8px
  page-pad: 16px
  tabs-height: 62px
components:
  - glass-panel
  - floating-tab-bar
  - next-stop-card
  - inset-grouped-list
  - segmented-control
  - stepper
  - map-pin
  - sheet
---

# Design System: Giro

## Overview

**The Dashboard Glass.** Giro lives on a phone clipped to a dashboard, in sunlight, glanced at between deliveries. The map fills the screen; every control floats over it as a sheet of iOS Liquid Glass (translucent, blurred, saturated, with a bright top rim), so the courier never loses the road picture. It should feel like an app Apple could have shipped: system font, system colours, SF-Symbols-style line icons, inset grouped lists, spring-eased sheets. Nothing decorative competes with the next stop.

Key characteristics:
- Full-bleed map, glass on top, never opaque chrome bands.
- One dominant object per screen: the next stop, its number, its ETA, and three big actions.
- Light and dark follow the iPhone; a setting can force either.
- Italian copy, plain verbs ("Naviga", "Consegnato", "Ricomincia il giro da qui").

## Colors

iOS system palette, swapped for the dark variants in dark mode. Blue is the only action colour; green and red mean outcome (delivered / not delivered); purple marks pickups; orange marks time windows; yellow tints notes. Text uses label / secondary label (62%) / tertiary (36%) opacity steps, never custom greys.

**The Outcome Colour Rule.** Green and red appear only for delivery outcomes and lateness, never for decoration or navigation.

## Typography

The system font only (SF Pro on iPhone). Body 17px, large titles 34px bold with tight tracking, tab labels 11px semibold (11px is the floor for any functional text). All numbers that change (ETAs, counts, km) use tabular figures so they don't jitter.

**The No-Eyebrow Rule.** No small uppercase kicker labels above titles; context goes in the subtitle or a tag.

## Layout

- Map: the whole viewport. Panel: absolutely positioned 8px from the sides, sitting above the tab bar, draggable between three detents (low = header + next card, mid = 60%, high = full).
- Tab bar: floating capsule, 14px side inset, 8px above the home indicator, 62px tall.
- Pages (Storico, Statistiche, Impostazioni): large title, then inset grouped lists on the grey system background.
- From 760px wide the panel and tabs become a 420px left column; sheets centre at 560px.
- Touch targets at least 44px; primary actions 50px tall.

## Elevation & Depth

Depth comes from the glass material, not from stacked shadows: `blur(28px) saturate(180%)`, a tinted fill, a 1px inner top highlight, a hairline rim, a specular edge (a 1px gradient border, bright at the top-left and fading along the sides, drawn with a masked `::before`), and one soft drop shadow. The route panel uses a denser fill (74% light, 72% dark) so text stays readable in sunlight. When the system asks for reduced transparency, glass becomes a near-opaque fill with no blur.

**The One Material Rule.** Every floating surface (panel, tab bar, map controls, toast, pick bar) uses the same `.glass` material; don't invent a second recipe.

## Shapes

Continuous, generous rounding: panel 30px, tab capsule 31px, buttons fully rounded (25px at 50px height), grouped cells 18px, the stop number tile 16px. Pins are capsules; the depot pin is a dark rounded square.

## Components

- **Glass panel:** grabber, header (title "Oggi", progress bar, stats line, actions), next stop, stop list. While a route is live the header compacts: start time inline after the title, a round bolt (re-optimise) and plus; progress and "fatte" appear only once the route has started.
- **Floating tab bar:** four tabs (Giro, Storico, Statistiche, Impostazioni), icon over label, active tab blue on a soft fill.
- **Next stop:** sits directly on the panel glass under a hairline (never a card inside the panel): 54px number tile, address, sub-line, ETA, tags, note in a yellow tint, photo thumbnails, then the action trio. When the next stop changes it enters with a short rise-and-unblur (the one authored motion moment).
- **Action trio:** Naviga (blue) · Consegnato (green) · Non consegnato (red tint) in one row, icon over label, 70px tall, columns .86fr / 1fr / 1.16fr so the longest label fits on one line; filled ones carry a light inner top highlight and a soft neutral shadow (never a coloured glow). The same trio is used in the stop sheet.
- **Inset grouped list:** rows with number, address, ETA; finished rows dim with a green or grey check.
- **Buttons:** filled (blue), tinted (blue on blue-tint), gray, green, green-tint, red-tint; `.big` for primary actions; round icon buttons.
- **Segmented control and stepper:** iOS style for navigator choice, appearance, order (Prima/Auto/Ultima), stop duration.
- **Map pins:** blue capsule numbered; purple for pickup; red when late; the next stop larger (44px) with a slow pulsing halo in its own colour; finished stops shrink to 22px green or grey dots so pending stops stay readable.
- **Sheets:** slide up from the bottom with a spring ease, sticky blurred top bar with grabber and "Fine".
- **Toast:** glass pill dropping from the top.

## Do's and Don'ts

### Do:
- **Do** keep the map visible behind every floating surface.
- **Do** use the iOS system colours (`#007aff` / `#0a84ff` blue) and the system font.
- **Do** use the shared inline SVG icon set (stroke 1.8, SF Symbols style).
- **Do** ease sheets and panel detents with `cubic-bezier(.32,.72,0,1)` and respect reduced motion.
- **Do** keep the three next-stop actions reachable in the low detent.
- **Do** keep the map attribution collapsed to its info button.

### Don't:
- **Don't** use emoji as icons.
- **Don't** add uppercase eyebrow/kicker labels.
- **Don't** put opaque full-width bars over the map.
- **Don't** use green or red outside delivery outcomes and lateness.
- **Don't** nest a card inside the glass panel.
