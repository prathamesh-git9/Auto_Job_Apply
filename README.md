## Auto Job Apply — JD Parser and Drive Saver

This app lets you paste a job posting URL (e.g. IBM’s Avature page) and:

- Extracts Responsibilities and Requirements with GPT
- Handles section-synonyms like “What you’ll do”, “What you’ll need”, “Required technical and professional expertise”, etc.
- Creates a Google Drive subfolder named `Company_Role` under your provided parent folder
- Saves the full JD as plain text named `JobTitle_jd.txt` inside that subfolder

Example job page: [IBM Software Developer - Python Developer](https://ibmglobal.avature.net/en_US/careers/JobDetail?jobId=71800&source=SN_LinkedIn)

---

### Prerequisites

- Node.js 18+
- An OpenAI API key (Project or User key)
- A Google Service Account with Drive API enabled (recommended), or be prepared to use local fallback storage
- The Google Drive parent folder is here: `https://drive.google.com/drive/folders/1V2T0tSm6cawEa0z8lESKB4lfLa2borzG?usp=sharing`
  - Parent folder ID: `1V2T0tSm6cawEa0z8lESKB4lfLa2borzG`
  - Share this folder with your service account email to allow creation inside it.

### Setup

1) Install dependencies:

```bash
npm install
```

2) Copy env template and fill values:

```bash
copy env.example .env   # On Windows PowerShell
# or
cp env.example .env     # On macOS/Linux
```

Fill `.env`:

```
OPENAI_API_KEY=sk-...
PORT=3000
GOOGLE_DRIVE_PARENT_FOLDER_ID=1V2T0tSm6cawEa0z8lESKB4lfLa2borzG
GOOGLE_APPLICATION_CREDENTIALS=./config/service-account.json
```

3) Put your Google service account JSON at `./config/service-account.json` and share the parent Drive folder with the service account email.

4) Start the server:

```bash
npm run dev
# or
npm start
```

Open http://localhost:3000 and paste a job URL.

### What it does

- Scrapes the page HTML
- Normalizes the text content
- Prompts GPT to robustly extract responsibilities and requirements (handling varied headings and synonyms)
- Attempts to create `Company_Role` in Drive, then uploads `JobTitle_jd.txt` (full JD text). If Drive isn’t configured, saves under local `./output` instead.

### Version Control

This project is set up for git. To push to your GitHub repo:

```bash
git init
git add -A
git commit -m \"Initial commit: JD parser and Drive upload\"
git branch -M main
git remote add origin https://github.com/prathamesh-git9/Auto_Job_Apply.git
git push -u origin main   # Requires GitHub authentication
```

### Notes

- Error handling includes graceful fallbacks and clear messages.
- If Google Drive credentials aren’t present or folder sharing isn’t set, the server will still parse and save locally.
- The parser looks for common synonyms like “What you’ll do”, “What you’ll need”, “Qualifications”, “Required/Preferred”, “Core responsibilities”, etc., and merges them accordingly.


