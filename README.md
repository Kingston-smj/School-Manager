# School Manager

School Manager is one web app for a school’s results, billing, ID cards, lesson plans, attendance, and subscription screen. The browser is the client on a computer or a phone.

Open the app at `public/index.html`. After login, the app opens a Dashboard for that account type (Admin, Staff, or Pupil). The hamburger menu opens Dashboard, Results, Billing, ID Cards, Lessons, Attendance, and Subscription. A school admin also sees Pupils, Staff, Subjects, Certificates, and Settings.

## Run the app

From the project folder:

```
node server/index.mjs
```

Then open [http://127.0.0.1:3000/](http://127.0.0.1:3000/).

The server listens on `127.0.0.1` only. It needs a Node.js version that includes the built-in `node:sqlite` module.

Copy `.env.example` to `.env` when you want to keep keys on this machine. The server reads `.env` at start. `.env` and `data/` are listed in `.gitignore`.

## Logs

Two local log files are written under `data/logs/`, one JSON object per line:

- `server.log` — startup, API requests with request ids, security audit events (logins, failures, denied requests, admin changes), and server errors.
- `client.log` — browser events forwarded from `public/log.js`: page views, JS errors, unhandled promise rejections, failed or slow API calls, and online/offline changes.

`public/log.js` keeps a bounded copy on the device (`sm_client_log` in localStorage, last 300 entries). The admin Settings screen can download it with **Download device log**. Client entries are batched to `POST /api/client-log`, which validates, rate-limits, and writes them to `client.log`. Passwords, access codes, tokens, card numbers, names, marks, and request bodies are never written to either log.

Both files rotate at 5 MB and keep 5 older files (`.1` to `.5`). Settings are in `.env.example`: `LOG_LEVEL`, `LOG_DIR`, `LOG_TO_FILE`, `LOG_STDOUT`, `LOG_MAX_BYTES`, `LOG_KEEP`. Logs also go to stdout as JSON so a hosted platform can collect them; on a serverless host where files are temporary, set `LOG_TO_FILE=0`.

## Database

Records live in `data/school.db`. The server uses `node:sqlite`. Access codes are stored as hashes.

On first start, if the pupils table is empty, the server imports `~/Downloads/schmanager-export/blobs.json`. Set `SCHOOL_EXPORT` to use a different export file. If that file is missing, the server stops. If the database has no admin hash yet, first start also needs `SCHOOL_CODE` in the environment, with at least six characters. The server stores the hash of that code.

`.env.example` also lists `SEED_DEMO_LOGINS`, `STAFF_CODE`, and `PUPIL_CODE`. This server build does not read those three names.

## Login

- **Admin:** enter the school name and the school access code.
- **Staff:** choose the school, then enter the staff ID card number and surname.
- **Pupil (parent):** choose the school, then enter the pupil’s ID card number and surname.

If a staff or pupil row has no saved credential yet, the surname is accepted once and then stored as a hash.

Staff can open Results, Lessons, and Attendance. A parent can open Results, Billing, ID Cards, and Attendance. The admin can open every menu item.

## Results

Results holds scores, report cards, pupils, classes, teachers, and school settings. Staff see Results as read-only for the classes assigned to them. Only the admin enters marks.

The Certificates screen (admin) can print:

- Promotion, excellence, good conduct, attendance, participation, and graduation certificates
- A blank class attendance register
- A class list

Each of those can be previewed, saved as a PDF, shared, or printed.

Adding or editing a pupil or teacher on the admin screens calls `admin_save_pupil` or `admin_save_staff`, and those writes go into the database. Marks saved with `put_cells` also go into the database.

Settings changes that the Results screen sends as `push_meta` or `push_all` currently receive `{ ok: true }` from the server. Those two actions do not write the database. A school admin should treat Settings changes sent that way as unsaved on the server. Photo uploads sent as `put_img` or `put_imgs` also return success without writing files. `get_imgs` returns an empty set.

## Billing

Billing talks to this server. It calls `/api` with the actions `billing_pupils`, `billing_get`, and `billing_put`.

- `billing_pupils` reads pupil names and classes from the school tables.
- `billing_get` reads the school’s billing record.
- `billing_put` saves billing settings and payments in the `billing_state` table.

The admin can set fees, record payments, and print bills and receipts. A parent sees that child’s bill and receipts after login.

The billing header can still show the default name “Your School Name” until the billing Settings fields are filled in.

## ID Cards

ID Cards is an admin screen. Cards are portrait, 54 × 85.6 mm, with a front and a back, a round photo, the name, the registration or staff number, and a QR code of that number. Attendance reads that QR code.

- **Pupils:** pick a class. Each pupil card uses the name, class, registration number, sex, date of birth, and photo from the school records.
- **Staff:** one card per staff member from the Staff list, plus anyone added by hand (for example Head of School). Each card can have a photo, position, staff number, and phone.

Layout can be one card per page, or A4 sheets of nine cards. A4 sheets print fronts first, then backs. Print double-sided and flip on the long edge. Cards can be saved as one PDF, shared, or downloaded as a ZIP with a separate PDF for each person.

Pupil photos, the logo, the stamp, school details, and teacher names come from Results. Log in as admin first.

## Lesson plans

Staff and the admin can write lesson plans. Pick the class, subject, topic, and time, then use Generate or Write it myself. Every part is editable: objectives, previous knowledge, materials, references, introduction, presentation steps, evaluation questions, summary, and assignment. Each plan also includes a lesson note. Headings in the note start with `## `.

The form follows the NERDC layout used on this screen:

- Term (1st, 2nd, or 3rd), week 1–12, the Nigerian class list, and a duration of 40 or 80 minutes
- Objectives that start with “By the end of the lesson, the students should be able to”
- A three-column presentation: Teacher’s Activities, Students’ Activities, and Board Summary

Vetting runs Draft → Pending Approval → Approved. The Head Teacher opens a plan, adds a comment, signs, and approves or returns it. An approved plan is locked for the author and prints with the stamp.

A teacher sees their own plans. The admin sees every plan and can filter by class and status. A teacher can save plans only for classes assigned to them.

Export is A4 PDF or Word (`.docx`). The first export loads those tools from the network; after that the browser can keep them for later use. Plans save on the phone first. The sync badge shows Saved locally or Synced when the upload finishes. Saved plans are stored in the `lesson_plans` table through `lp_save`, `lp_list`, `lp_del`, and `lp_review`.

Lesson AI generation is not connected yet. The Lessons screen posts to `/api/lesson-background`, and the server returns 503. Generate then fills the plan from the built-in template. The prompt text for a later model call is in `server/lesson-prompts.mjs`. `.env.example` has places for Claude, Groq, Gemini, and Grok keys. Those keys are unused while generation is disconnected.

## Attendance

Choose the date and the class. The admin can also choose Staff. Tap Scan ID cards and point the camera at a card’s QR code. The person is marked present with the time. A second scan shows that the person is already marked. Tap a name to mark or unmark by hand. Download the list as CSV.

Scanning uses the phone’s built-in QR reader when the browser provides one. Otherwise the page loads a small scanner library, which needs the network the first time. If the live camera is blocked, use Take photo of a card.

Arrival and pickup records sync to the school server with `att_push` and `att_pull`, so phones that can reach the server see the same records. Changes wait on the phone when it is offline and upload when the network returns. The header shows Synced, waiting, or Offline. Staff see and change their own classes. The admin sees every class. A parent can open that pupil’s attendance days.

**Arrival.** Each child marked present can be alerted with the phone icon, or with Alert next parent. WhatsApp opens with the message ready, or the phone can send SMS.

**Pickup.** Scan the card when the child is collected. After closing time plus the grace minutes, the late fee is worked out from the Pickup settings (closing time, free minutes, fee per period, flat fee, and currency). Still at school lists children who have not been collected, with an alert button. Late fees have an Unpaid / Paid toggle and a CSV download. Unpaid late fees from all days are listed on the Pickup tab.

Parent phone numbers come from the pupil record (Parent’s phone). A number that starts with 0 is given the country code, default 234.

Automatic SMS through Termii is not connected. The Attendance page asks the server for `sms_info` and `sms_send`. Those actions are not in this build, so the page keeps the WhatsApp and Phone SMS buttons. Leave `TERMII_API_KEY` and `TERMII_SENDER_ID` blank until that work is wired.

## Stamp and signature

In Results → Settings, Official stamp designer offers four designs: Classic seal, Bold band, Rosette, and Office badge. Set the stamp name, motto, centre, colour, and ink look. Name and motto default to the school name and tagline. Use this stamp saves the design for report sheets and certificates.

Head of School’s signature can be drawn once with a finger (dark blue, black, or blue ink, with Undo and Clear). It is saved as a transparent image and placed inside the stamp. For the neatest result, set the stamp centre to Blank (for signature). With a signature and no stamp, the sheet shows the signature above a signing line.

Uploading a picture in Signature / stamp still replaces the designed stamp on the page. Because `push_meta` does not write the database, a stamp or signature saved only through Settings may stay on that phone.

## Subscription

The Subscription screen is on the hamburger menu for the admin. The page can show plans, a bank-transfer claim, a Paystack button, and a backup download. Those buttons call `/api` actions such as `pay_info`, `pay_init`, `pay_claim`, `pay_check`, and `bk`. This server does not implement those actions. The pay screen then shows “That action is not in this build yet”.

Paystack is not connected. Leave `PAYSTACK_SECRET_KEY` blank until card payment is wired.

The login banner can still show a paid-until date when the school row has one. After that date the banner says saving is paused. A school marked suspended is described as locked on that banner.

## Other pages in this folder

`/owner/` is still in `public/owner/`. It is not wired to this database yet. Creating schools, setting prices, confirming bank transfers, and deleting a school from that console are not part of this server build.

`/privacy/` and `/terms/` are plain-language drafts. Have a lawyer review them before a public deployment.

`/results/`, `/billing/`, `/idcards/`, `/lessons/`, `/attendance/`, and `/pay/` can still be opened as their own files. Day-to-day use is the one page at `/`.

## What this build stores on the server

These writes go into `data/school.db` (or files under `data/`):

- First-start import of the school export
- Pupil and staff rows saved from the admin screens
- Marks saved with `put_cells` or `score_put`
- Attendance sync (`att_push`)
- Billing state (`billing_put`)
- Lesson plans (`lp_save`, `lp_del`, `lp_review`)
- School location (`save_location`)
- Login sessions and the audit log

These screens or actions are present and do not complete on the server:

- Lesson generation (`/api/lesson-background` returns 503; Generate uses the template)
- Settings sync through `push_meta` and `push_all`
- Photo sync through `put_img` and `put_imgs`
- Paystack, bank-transfer renewal, and the Subscription backup button
- Termii automatic SMS
- The `/owner/` console
