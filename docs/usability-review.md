# Usability review

Each screen was checked against the usability list. These are the fixes.

## Words

- Driver menu and send screen now say **Send slip**, not Submit or Send.
- Finance slip date buttons now say **Show today**, **Show this week**, and **Show this month**.
- Sign-in, code, password, and load errors now say what to do next.
- The session-ended line now says **Your session ended. Sign in again.**

## Type, contrast, and colour

- Finance date and queried lines were under 16px. They are now 16px.
- Overdrawn credit still uses colour, and the word **Overdrawn** stays next to the amount.
- Slip status still uses a word and a mark, not colour alone.

## Keyboard and screen reader

- A **Skip to content** link is the first control.
- After each screen opens, focus moves to the page heading.
- Page headings can take focus.

## Small screens

- Finance slip date buttons stack on a narrow phone so the row does not scroll sideways.
- Long text wraps, and images and tables stay within the screen.

## States

- Sign in shows a loading line while the session is checked.
- Sign in, change password, and authenticator screens show the offline banner.
- Admin loading and error screens show the offline banner.
- Authenticator setup keeps the page title while it loads.

## Motion

- The spinner and the loading pulse now last 200 ms.
- Reduced motion still turns animation off.

## Send a slip

- The send screen has a **Help** link with five short steps.
- A successful send shows **Sent** and stays until **Dismiss**.
