"use strict";

require("dotenv").config();
const path = require("path");
const fs = require("fs");
const { Readable } = require("stream");
const express = require("express");
const axios = require("axios");
const cheerio = require("cheerio");
const sanitize = require("sanitize-filename");
const { google } = require("googleapis");
const OpenAI = require("openai");

const app = express();
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const PARENT_FOLDER_ID = process.env.GOOGLE_DRIVE_PARENT_FOLDER_ID || "";

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

const openai = new OpenAI({
	apiKey: process.env.OPENAI_API_KEY,
});

function isValidUrl(maybeUrl) {
	try {
		new URL(maybeUrl);
		return true;
	} catch {
		return false;
	}
}

async function fetchPageHtml(url) {
	const headers = {
		"User-Agent":
			"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
		Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
		"Accept-Language": "en-US,en;q=0.9",
		"Cache-Control": "no-cache",
		Pragma: "no-cache",
	};
	const resp = await axios.get(url, { headers, timeout: 30000, maxRedirects: 5 });
	return resp.data;
}

function extractCleanTextFromHtml(html) {
	const $ = cheerio.load(html);
	// Remove non-content nodes
	["script", "style", "noscript", "template", "svg", "iframe"].forEach((sel) => $(sel).remove());

	// Prefer main content if present
	let main = $("main");
	if (!main.length) main = $("article");
	const root = main.length ? main : $("body");

	// Collect text blocks preserving structure hints
	let lines = [];
	root.find("*").each((_, el) => {
		const tag = el.tagName?.toLowerCase?.() || "";
		if (!tag) return;
		// Skip hidden
		const isHidden = $(el).css("display") === "none" || $(el).attr("aria-hidden") === "true";
		if (isHidden) return;

		let text = $(el).text();
		if (!text) return;
		text = text.replace(/\u00A0/g, " ").replace(/\s+/g, " ").trim();
		if (!text) return;

		if (/^h[1-6]$/.test(tag)) {
			lines.push(`\n\n## ${text}`);
		} else if (tag === "li") {
			lines.push(`- ${text}`);
		} else if (["p", "section", "div"].includes(tag)) {
			// heuristic: keep paragraphs that are not just boilerplate
			if (text.length >= 30) lines.push(text);
		}
	});

	let content = lines.join("\n");
	// Normalize excessive newlines
	content = content.replace(/\n{3,}/g, "\n\n").trim();
	return content;
}

function hostToCompany(urlString) {
	try {
		const host = new URL(urlString).hostname; // e.g., ibmglobal.avature.net
		// try to derive brand from known hosts
		if (host.includes("ibm")) return "IBM";
		if (host.includes("microsoft")) return "Microsoft";
		if (host.includes("google")) return "Google";
		if (host.includes("amazon")) return "Amazon";
		if (host.includes("meta")) return "Meta";
		// otherwise take the first label
		const first = host.split(".")[0];
		return first ? first.replace(/[^a-zA-Z0-9]+/g, " ").trim() : "";
	} catch {
		return "";
	}
}

async function callGptForExtraction(fullText, originalUrl) {
	if (!openai.apiKey) {
		return {
			warning: "OPENAI_API_KEY not configured; skipping GPT extraction.",
			job_title: "",
			company: "",
			location: "",
			requirements: [],
			responsibilities: [],
		};
	}

	const system = [
		"You are an expert job-description parser. Extract clearly and conservatively.",
		"Return a strict JSON object with keys: job_title, company, location, requirements, responsibilities.",
		"Handle synonyms and varied headings, including:",
		"- responsibilities: \"Responsibilities\", \"What you will do\", \"What you'll do\", \"Duties\", \"Core responsibilities\", \"Your role\", \"Your day-to-day\"",
		"- requirements: \"Requirements\", \"What you’ll need\", \"Qualifications\", \"Required\", \"Preferred\", \"Basic Qualifications\", \"Required technical and professional expertise\"",
		"Merge items from synonymous sections. Remove duplicates. Keep each list item clear, concise, and atomic.",
	].join("\n");

	const user = [
		"Extract the structure below from this job description text.",
		"JSON shape: {",
		'  "job_title": string,',
		'  "company": string,',
		'  "location": string,',
		'  "requirements": string[],',
		'  "responsibilities": string[]',
		"}",
		`URL: ${originalUrl}`,
		"TEXT:",
		fullText.slice(0, 25_000), // safety limit
	].join("\n");

	const completion = await openai.chat.completions.create({
		model: "gpt-4o-mini",
		response_format: { type: "json_object" },
		messages: [
			{ role: "system", content: system },
			{ role: "user", content: user },
		],
		temperature: 0.2,
	});

	let parsed = {
		job_title: "",
		company: "",
		location: "",
		requirements: [],
		responsibilities: [],
	};

	const content = completion.choices?.[0]?.message?.content;
	if (content) {
		try {
			const json = JSON.parse(content);
			parsed = {
				job_title: String(json.job_title || "").trim(),
				company: String(json.company || "").trim(),
				location: String(json.location || "").trim(),
				requirements: Array.isArray(json.requirements) ? json.requirements.map((x) => String(x).trim()).filter(Boolean) : [],
				responsibilities: Array.isArray(json.responsibilities) ? json.responsibilities.map((x) => String(x).trim()).filter(Boolean) : [],
			};
		} catch {
			// ignore parse failure
		}
	}
	return parsed;
}

function ensureOutputDir() {
	const outDir = path.join(__dirname, "..", "output");
	if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
	return outDir;
}

function makeDriveClientIfConfigured() {
	try {
		const keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
		if (!keyFile || !fs.existsSync(keyFile)) {
			return null;
		}
		const auth = new google.auth.GoogleAuth({
			keyFile,
			scopes: ["https://www.googleapis.com/auth/drive"],
		});
		const drive = google.drive({ version: "v3", auth });
		return drive;
	} catch {
		return null;
	}
}

async function ensureDriveSubfolder(drive, parentFolderId, subfolderName) {
	const q = [
		`name = '${subfolderName.replace(/'/g, "\\'")}'`,
		`and '${parentFolderId}' in parents`,
		"and mimeType = 'application/vnd.google-apps.folder'",
		"and trashed = false",
	].join(" ");
	const list = await drive.files.list({
		q,
		fields: "files(id, name)",
		pageSize: 1,
	});

	if (list.data.files && list.data.files.length > 0) {
		return list.data.files[0].id;
	}

	const createRes = await drive.files.create({
		requestBody: {
			name: subfolderName,
			mimeType: "application/vnd.google-apps.folder",
			parents: [parentFolderId],
		},
		fields: "id",
	});
	return createRes.data.id;
}

async function uploadPlainTextToDrive(drive, folderId, fileName, content) {
	const createRes = await drive.files.create({
		requestBody: {
			name: fileName,
			parents: [folderId],
		},
		media: {
			mimeType: "text/plain",
			body: Readable.from([content]),
		},
		fields: "id",
	});
	return createRes.data.id;
}

app.post("/api/parse-job", async (req, res) => {
	try {
		const { url } = req.body || {};
		if (!url || !isValidUrl(url)) {
			return res.status(400).json({ success: false, error: "Invalid or missing URL." });
		}

		// 1) Fetch and extract text
		const html = await fetchPageHtml(url);
		const text = extractCleanTextFromHtml(html);
		if (!text || text.length < 60) {
			return res.status(422).json({ success: false, error: "Unable to extract meaningful text from the page." });
		}

		// 2) GPT extraction
		const extracted = await callGptForExtraction(text, url);

		let jobTitle = extracted.job_title || "";
		let company = extracted.company || hostToCompany(url);
		let location = extracted.location || "";

		// Heuristic adjustments for IBM Avature sample
		if (!company && /ibm/i.test(text)) company = "IBM";
		if (!jobTitle) {
			// Try to pick from heading lines
			const titleMatch = text.match(/##\s+([^\n]{6,100})/);
			if (titleMatch) jobTitle = titleMatch[1].trim();
		}

		const responsibilities = Array.isArray(extracted.responsibilities) ? extracted.responsibilities : [];
		const requirements = Array.isArray(extracted.requirements) ? extracted.requirements : [];

		// 3) Prepare Drive upload data
		const roleSafe = sanitize((jobTitle || "Role").replace(/\s+/g, " ").trim()) || "Role";
		const companySafe = sanitize((company || "Company").replace(/\s+/g, " ").trim()) || "Company";
		const folderName = `${companySafe}_${roleSafe}`.slice(0, 180);
		const fileBaseName = `${roleSafe}_jd`.slice(0, 180);
		const fileName = `${fileBaseName}.txt`;

		const fullPlainText = [
			`Title: ${jobTitle || "(unknown)"}`,
			`Company: ${company || "(unknown)"}`,
			`Location: ${location || "(unknown)"}`,
			`URL: ${url}`,
			"",
			"--- FULL JOB DESCRIPTION TEXT ---",
			text,
			"",
			"--- PARSED (Responsibilities) ---",
			...responsibilities.map((x) => `- ${x}`),
			"",
			"--- PARSED (Requirements) ---",
			...requirements.map((x) => `- ${x}`),
			"",
		].join("\n");

		let storageInfo = {};

		// 4) Try Google Drive
		try {
			if (!PARENT_FOLDER_ID) throw new Error("No GOOGLE_DRIVE_PARENT_FOLDER_ID provided.");
			const drive = makeDriveClientIfConfigured();
			if (!drive) throw new Error("Google Drive not configured (missing or invalid GOOGLE_APPLICATION_CREDENTIALS).");

			const folderId = await ensureDriveSubfolder(drive, PARENT_FOLDER_ID, folderName);
			const fileId = await uploadPlainTextToDrive(drive, folderId, fileName, fullPlainText);

			storageInfo = { provider: "google-drive", folderId, fileId };
		} catch (driveErr) {
			// 5) Fallback: save locally
			const outDir = ensureOutputDir();
			const localFolder = path.join(outDir, folderName);
			if (!fs.existsSync(localFolder)) fs.mkdirSync(localFolder, { recursive: true });
			const localPath = path.join(localFolder, fileName);
			fs.writeFileSync(localPath, fullPlainText, "utf8");
			storageInfo = { provider: "local", path: path.relative(path.join(__dirname, ".."), localPath) };
		}

		return res.json({
			success: true,
			parsed: {
				job_title: jobTitle,
				company,
				location,
				responsibilities,
				requirements,
			},
			storage: storageInfo,
		});
	} catch (err) {
		const msg = err && err.message ? err.message : "Unexpected error";
		return res.status(500).json({ success: false, error: msg });
	}
});

app.listen(PORT, () => {
	console.log(`Server listening on http://localhost:${PORT}`);
});


