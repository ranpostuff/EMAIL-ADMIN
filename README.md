# RescuePriority · Mint

The admin app runs from the repository root on Vercel. Keep the api and fonts folders alongside index.html. The student site lives in the separate ambot-oy repository.

## Analytics

- Open Data for live history, the July and August 2026 simulations, paper figures, JSON import and daily CSV export. The simulations contain 91 and 88 reports respectively. They are examples. Paper figures have a separate, read-only view.
- Select a month or use the arrows. The calendar uses Philippine time.
- Select the Daily reports heading to change the chart. Sections is available with live history. The daily bars use dark green for the highest count in that month, including ties. Use the style selector to switch to a line.
- The daily view ranks the five most frequent incident types and locations. Each list scales its bars to the highest count in that list.
- Choosing a file previews it locally. Save to website can write records to shared history. Use a separate test database for simulations.

## Before using real records

The inherited Firebase demo rules allow public reads of students and reports, public lookup of password hashes by LRN and some anonymous writes. Keep demo data fictitious. Use server-side student authentication and restrict access to authorized users before a school rollout. Review RULES-NOTES.md, DEMO.md and SETUP-NOTIFICATIONS.md. Keep secrets on the server.

Code updates do not remove old Firebase records or change deployed rules. Use only a coordinated test for notification drills. Real recipients may be contacted by the alert service.
