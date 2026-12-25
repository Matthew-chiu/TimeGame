# Prototyping

Small tools, hosted at tapthetime.com.

- `resume/`: Resume Manager. Swap bullet points in a .docx resume.
- `resume-fix/`: Resume Fix. A copy of Resume Manager that stays under latex.ytotech.com's compile limits (counts its own compiles, waits when the service says to, never resends the same source, compiles after a 2.5 s typing pause), won't put the same bullet in two slots, and edits Word files without changing their formatting.
- `networking/`: Networking. Track contacts, how you met, and when to follow up.
- `jobs/`: Job Tracker. Track applications by status, with next steps and links.

Static files, no build step. To run locally: `python3 -m http.server` in this folder.
