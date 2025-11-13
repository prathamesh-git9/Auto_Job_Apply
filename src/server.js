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

let openai = null;
if (process.env.OPENAI_API_KEY) {
	openai = new OpenAI({
		apiKey: process.env.OPENAI_API_KEY,
	});
}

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
			const tlow = text.toLowerCase();
			const headingSyns = [
				"responsibilities", "what you will do", "what you'll do", "core development", "code quality", "collaboration",
				"requirements", "what you’ll need", "what you'll need", "qualifications", "required technical and professional expertise",
				"preferred technical and professional experience", "preferred qualifications", "nice to have", "bonus",
				"technology stack", "tech stack", "our tech stack", "your role", "your role and responsibilities",
				"about", "about ibm", "about business unit", "your life"
			];
			const looksHeading =
				(headingSyns.some((k) => tlow.includes(k))) ||
				(/^[A-Z0-9\s&@/+:\-]+$/.test(text) && text.length <= 80) ||
				((/^[A-Z][^a-z]*$/.test(text)) && text.length <= 80);
			if (looksHeading) {
				lines.push(`\n\n## ${text}`);
			} else if (text.length >= 30) {
				lines.push(text);
			}
		}
	});

	let content = lines.join("\n");
	// Normalize excessive newlines
	content = content.replace(/\n{3,}/g, "\n\n").trim();
	return content;
}

function extractPageTitle(html) {
	try {
		const $ = cheerio.load(html);
		const raw = ($("title").first().text() || "").trim();
		if (!raw) return "";
		const parts = raw.split(/\s+\|\s+|\s+-\s+/);
		return (parts[0] || raw).trim();
	} catch {
		return "";
	}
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
	if (!openai) {
		return {
			meta: {
				job_title: "",
				company: "",
				location: "",
				seniority_level: "",
				employment_type: "",
				work_arrangement: "",
			},
			responsibilities: [],
			must_have_skills: {
				languages: [],
				frameworks: [],
				databases: [],
				devops_tools: [],
				testing_tools: [],
				cloud_platforms: [],
				security: [],
				other_tech: [],
				practices: [],
				soft_skills: [],
			},
			nice_to_have_skills: {
				languages: [],
				frameworks: [],
				databases: [],
				devops_tools: [],
				testing_tools: [],
				cloud_platforms: [],
				security: [],
				other_tech: [],
				practices: [],
				soft_skills: [],
			},
			tech_stack_section: [],
			domain_focus: [],
			company_values: [],
			hard_constraints: {
				min_experience_years: null,
				degree_required: "",
				citizenship_or_visa_constraints: "",
			},
		};
	}

	const system = [
		"You are a strict job description parser. Your goal is to extract all information needed to auto-tailor a CV for this job.",
		"You must output valid JSON only, matching the provided schema exactly. Do not add fields.",
		"Mapping rules:",
		"1) Responsibilities: actions the candidate will do (implement, design, build, debug, collaborate, participate). Source sections include:",
		"   'Your role and responsibilities', 'Core development', 'What you will do', 'Duties', 'Job responsibilities', 'Code Quality & Testing', 'Collaboration'.",
		"   Exclude company marketing like 'About IBM', 'About the business unit'.",
		"2) Must-have vs Nice-to-have:",
		"   Must-have: content under 'Required technical and professional expertise', 'Required skills', 'Basic qualifications', 'Must have', 'Minimum qualifications', plus explicit hard constraints (years, degree).",
		"   Nice-to-have: content under 'Preferred technical and professional experience', 'Preferred qualifications', 'Nice to have', 'Bonus'. Do NOT merge into must-have.",
		"3) Skill bucketing (for both must_have and nice_to_have):",
		"   languages, frameworks, databases, devops_tools, testing_tools, cloud_platforms, security, other_tech, practices, soft_skills. Deduplicate aggressively.",
		"4) Tech stack & domain:",
		"   tech_stack: explicit 'Technology Stack' items, normalized to atomic items.",
		"   domain_focus: short phrases describing the space (e.g., 'AI infrastructure', 'LLM / agentic systems', 'MCP gateways and A2A agents', 'Cloud-native, microservices').",
		"5) Company values & culture: growth mindset, feedback culture, collaboration, experimentation, diversity & inclusion statements.",
		"6) Hard constraints:",
		"   min_experience_years (parse the minimum), degree_required, citizenship_or_visa_constraints. Set null/empty if unknown. No guesses.",
	].join("\n");

	const user = [
		"Return JSON with this exact structure (all keys required):",
		"{",
		'  "meta": {',
		'    "job_title": "",',
		'    "company": "",',
		'    "location": "",',
		'    "seniority_level": "",',
		'    "employment_type": "",',
		'    "work_arrangement": ""',
		"  },",
		'  "responsibilities": [],',
		'  "must_have_skills": {',
		'    "languages": [], "frameworks": [], "databases": [], "devops_tools": [], "testing_tools": [], "cloud_platforms": [], "security": [], "other_tech": [], "practices": [], "soft_skills": []',
		"  },",
		'  "nice_to_have_skills": {',
		'    "languages": [], "frameworks": [], "databases": [], "devops_tools": [], "testing_tools": [], "cloud_platforms": [], "security": [], "other_tech": [], "practices": [], "soft_skills": []',
		"  },",
		'  "tech_stack": [],',
		'  "domain_focus": [],',
		'  "company_values": [],',
		'  "hard_constraints": { "min_experience_years": null, "degree_required": "", "citizenship_or_visa_constraints": "" }',
		"}",
		"Use the mapping rules above.",
		`URL: ${originalUrl}`,
		"TEXT:",
		fullText.slice(0, 24000),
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

	let parsed = null;

	const content = completion.choices?.[0]?.message?.content;
	if (content) {
		try {
			const json = JSON.parse(content);
			parsed = json;
		} catch {
			// ignore parse failure
		}
	}

	// Ensure full shape even if model omitted keys
	const emptyBuckets = {
		languages: [], frameworks: [], databases: [], devops_tools: [], testing_tools: [], cloud_platforms: [], security: [], other_tech: [], practices: [], soft_skills: [],
	};
	if (!parsed || typeof parsed !== "object") {
		return {
			meta: { job_title: "", company: "", location: "", seniority_level: "", employment_type: "", work_arrangement: "" },
			responsibilities: [],
			must_have_skills: { ...emptyBuckets },
			nice_to_have_skills: { ...emptyBuckets },
			tech_stack: [],
			domain_focus: [],
			company_values: [],
			hard_constraints: { min_experience_years: null, degree_required: "", citizenship_or_visa_constraints: "" },
		};
	}
	parsed.meta = parsed.meta || { job_title: "", company: "", location: "", seniority_level: "", employment_type: "", work_arrangement: "" };
	parsed.responsibilities = Array.isArray(parsed.responsibilities) ? parsed.responsibilities : [];
	parsed.must_have_skills = parsed.must_have_skills || { ...emptyBuckets };
	parsed.nice_to_have_skills = parsed.nice_to_have_skills || { ...emptyBuckets };
	for (const key of Object.keys(emptyBuckets)) {
		parsed.must_have_skills[key] = Array.isArray(parsed.must_have_skills[key]) ? parsed.must_have_skills[key] : [];
		parsed.nice_to_have_skills[key] = Array.isArray(parsed.nice_to_have_skills[key]) ? parsed.nice_to_have_skills[key] : [];
	}
	parsed.tech_stack = Array.isArray(parsed.tech_stack) ? parsed.tech_stack : [];
	parsed.domain_focus = Array.isArray(parsed.domain_focus) ? parsed.domain_focus : [];
	parsed.company_values = Array.isArray(parsed.company_values) ? parsed.company_values : [];
	parsed.hard_constraints = parsed.hard_constraints || { min_experience_years: null, degree_required: "", citizenship_or_visa_constraints: "" };
	if (parsed.hard_constraints.min_experience_years !== null) {
		const n = Number(parsed.hard_constraints.min_experience_years);
		parsed.hard_constraints.min_experience_years = Number.isFinite(n) ? n : null;
	}
	parsed.hard_constraints.degree_required = String(parsed.hard_constraints.degree_required || "").trim();
	parsed.hard_constraints.citizenship_or_visa_constraints = String(parsed.hard_constraints.citizenship_or_visa_constraints || "").trim();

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

function normalize(str) {
	return String(str || "").replace(/\s+/g, " ").trim();
}

function matchHeadingForSection(headingText) {
	const h = headingText.toLowerCase();
	const respSyn = [
		"responsibilities",
		"what you will do",
		"what you'll do",
		"duties",
		"core responsibilities",
		"your role",
		"your day-to-day",
		"your role and responsibilities",
	];
	const reqSyn = [
		"requirements",
		"what you’ll need",
		"what you'll need",
		"qualifications",
		"required technical and professional expertise",
		"required",
		"preferred",
		"basic qualifications",
		"required skills",
		"preferred skills",
		"must have",
		"nice to have",
	];
	if (respSyn.some((k) => h.includes(k))) return "responsibilities";
	if (reqSyn.some((k) => h.includes(k))) return "requirements";
	return null;
}

function heuristicExtractListsFromText(fullText) {
	const responsibilities = [];
	const requirements = [];

	const lines = fullText.split(/\r?\n/);
	let currentSection = null;
	let collectBuffer = [];

	function flushBuffer() {
		if (!collectBuffer.length) return;
		const target = currentSection === "responsibilities" ? responsibilities : requirements;
		for (const item of collectBuffer) {
			const clean = normalize(item.replace(/^-\s*/, ""));
			if (clean && !target.includes(clean)) target.push(clean);
		}
		collectBuffer = [];
	}

	for (let i = 0; i < lines.length; i++) {
		const raw = String(lines[i] || "");
		const trimmed = raw.trim();

		// Heading detection
		if (trimmed.startsWith("## ")) {
			// new heading starts — flush previous buffer
			if (currentSection) flushBuffer();
			const heading = trimmed.slice(3);
			const section = matchHeadingForSection(heading);
			currentSection = section;
			continue;
		}

		// Lightweight heading detection without explicit markers
		const inlineSection = matchHeadingForSection(trimmed);
		if (inlineSection) {
			if (currentSection) flushBuffer();
			currentSection = inlineSection;
			continue;
		}

		// If within a section, collect bullets or paragraphs until next heading
		if (currentSection) {
			if (!trimmed) {
				// blank line: mild boundary — allow small gaps
				continue;
			}
			// stop if a new heading-like paragraph begins (rough heuristic)
			if (/^(about|introduction|benefits|location|salary|apply)\b/i.test(trimmed)) {
				flushBuffer();
				currentSection = null;
				continue;
			}
			if (trimmed.startsWith("- ")) {
				collectBuffer.push(trimmed);
			} else if (/^\d+[\).\s]/.test(trimmed)) {
				collectBuffer.push(trimmed.replace(/^\d+[\).\s]/, "- "));
			} else if (trimmed.length > 40) {
				// long paragraph — treat as item if it looks descriptive
				collectBuffer.push(`- ${trimmed}`);
			}
		}
	}

	if (currentSection) flushBuffer();

	// Deduplicate, trim
	const uniq = (arr) => {
		const seen = new Set();
		const out = [];
		for (const v of arr) {
			const k = v.toLowerCase();
			if (!seen.has(k)) {
				seen.add(k);
				out.push(v);
			}
		}
		return out;
	};

	return {
		responsibilities: uniq(responsibilities),
		requirements: uniq(requirements),
	};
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

function uniqList(list) {
	const s = new Set();
	const out = [];
	for (const v of list) {
		const k = String(v).trim().toLowerCase();
		if (!k) continue;
		if (!s.has(k)) {
			s.add(k);
			out.push(String(v).trim());
		}
	}
	return out;
}

function collectSectionBullets(text, headingSynonyms) {
	const lines = text.split(/\r?\n/);
	let collecting = false;
	const bullets = [];
	for (let i = 0; i < lines.length; i++) {
		const line = String(lines[i] || "").trim();
		if (line.startsWith("## ")) {
			const heading = line.slice(3).toLowerCase();
			collecting = headingSynonyms.some((h) => heading.includes(h));
			continue;
		}
		// inline heading detection without explicit markers
		if (!collecting) {
			const low = line.toLowerCase();
			if (headingSynonyms.some((h) => low.includes(h))) {
				collecting = true;
				continue;
			}
		}
		if (!collecting) continue;
		// handle unicode bullets embedded in lines; split into atomic bits
		if (line.includes("•")) {
			const parts = line.split(/•\s*/g).map((s) => s.trim()).filter(Boolean);
			for (const part of parts) bullets.push(part);
		} else if (line.startsWith("- ")) {
			bullets.push(line.replace(/^- +/, "").trim());
		} else if (/^\d+[\).\s]/.test(line)) {
			bullets.push(line.replace(/^\d+[\).\s]/, "").trim());
		} else if (line.length > 40) {
			bullets.push(line);
		}
	}
	// filter obvious marketing/noise
	const noise = /(introduction|about ibm|about business unit|your life @|privacy|terms of use|accessibility|apply now|back to search results)/i;
	const filtered = bullets.filter((b) => !noise.test(b));
	return uniqList(filtered);
}

function collectBulletsAfter(text, headingRegex) {
	const lower = text.toLowerCase();
	const m = lower.match(headingRegex);
	if (!m) return [];
	const startIdx = m.index || 0;
	const after = text.slice(startIdx);
	// stop at next heading marker if present
	const nextHeadingIdx = after.indexOf("\n## ");
	const segment = nextHeadingIdx > 0 ? after.slice(0, nextHeadingIdx) : after;

	const bullets = [];
	// split by lines and also by unicode bullets
	const parts = segment.split(/\r?\n/);
	for (let raw of parts) {
		const line = String(raw || "").trim();
		if (!line) continue;
		if (line.includes("•")) {
			const sub = line.split(/•\s*/g).map((s) => s.trim()).filter(Boolean);
			for (const s of sub) bullets.push(s);
		} else if (line.startsWith("- ")) {
			bullets.push(line.replace(/^- +/, "").trim());
		} else if (/^\d+[\).\s]/.test(line)) {
			bullets.push(line.replace(/^\d+[\).\s]/, "").trim());
		} else if (line.length > 40) {
			bullets.push(line);
		}
	}
	const noise = /(introduction|about ibm|about business unit|your life @|privacy|terms of use|accessibility|apply now|back to search results)/i;
	const filtered = bullets.filter((b) => !noise.test(b));
	return uniqList(filtered);
}

function filterResponsibilities(items) {
	const verbs = /^(implement|build|develop|create|design|write|achieve|follow|participate|work with|collaborate|help maintain|contribute|maintain|manage|debug|test|document|lead|own|operate|deploy|monitor|review|improve|architect|plan)\b/i;
	const bannedStarts = /^(few years|strong understanding|experience with|experience developing|familiarity with|knowledge of|understanding of|ability to|eagerness to)\b/i;
	const marketingRx = /(a career in|renowned legacy|growth and innovation thrive|ibmers|about ibm|your life @ ibm|about business unit)/i;
	const techStartRx = /^(fastapi|sqlalchemy|alembic|redis|pytest|black|mypy|ruff|pylint|docker|kubernetes|linux|aws|gcp|azure|oauth2|oidc|jwt|rbac)\b/i;

	const out = [];
	for (const raw of items) {
		const t = String(raw || "").trim();
		if (!t) continue;
		if (marketingRx.test(t)) continue;
		if (bannedStarts.test(t)) continue;
		if (techStartRx.test(t)) continue; // tech stack line, not a responsibility
		if (!verbs.test(t)) continue; // must begin with an action verb/phrase
		// clean leading bullets
		const clean = t.replace(/^[-•]\s*/, "");
		out.push(clean);
	}
	return uniqList(out);
}

function bucketizeSkills(items) {
	const buckets = {
		languages: [], frameworks: [], databases: [], devops_tools: [], testing_tools: [], cloud_platforms: [], security: [], other_tech: [], practices: [], soft_skills: [],
	};
	const marketingRx = /(a career in|renowned legacy|growth and innovation thrive|ibmers|about ibm|your life @ ibm|about business unit)/i;
	// token -> normalized label
	const label = {
		"python":"Python","java":"Java","c++":"C++","c#":"C#","javascript":"JavaScript","typescript":"TypeScript","go":"Go","golang":"Go","rust":"Rust","ruby":"Ruby","php":"PHP","sql":"SQL",
		"fastapi":"FastAPI","flask":"Flask","django":"Django","starlette":"Starlette","react":"React","node":"Node.js","express":"Express","spring":"Spring",".net":".NET","pydantic":"Pydantic","sqlalchemy":"SQLAlchemy","alembic":"Alembic",
		"postgres":"PostgreSQL","postgresql":"PostgreSQL","sqlite":"SQLite","mysql":"MySQL","redis":"Redis","mongodb":"MongoDB","cassandra":"Cassandra","oracle":"Oracle",
		"docker":"Docker","kubernetes":"Kubernetes","k8s":"Kubernetes","jenkins":"Jenkins","github actions":"GitHub Actions","gitlab ci":"GitLab CI","git":"Git","terraform":"Terraform","ansible":"Ansible","helm":"Helm","makefile":"Makefile","makefiles":"Makefile","linux":"Linux",
		"pytest":"pytest","junit":"JUnit","jest":"Jest","selenium":"Selenium","cypress":"Cypress","testng":"TestNG",
		"aws":"AWS","azure":"Azure","gcp":"GCP","google cloud":"GCP","ibm cloud":"IBM Cloud","ibmcloud":"IBM Cloud",
		"oauth2":"OAuth2","oidc":"OIDC","jwt":"JWT","rbac":"RBAC","owasp":"OWASP Top 10","bandit":"Bandit","pip-audit":"pip-audit","secrets":"secrets management","sso":"SSO","tls":"TLS","https":"HTTPS",
		"ci/cd":"CI/CD","tdd":"TDD","pair programming":"pair programming","agile":"Agile","scrum":"Scrum","sprints":"sprints","standups":"standups","code reviews":"code reviews","linting":"linting","mypy":"mypy","pylint":"Pylint","ruff":"Ruff","black":"Black"
	};
	const cats = {
		languages: ["python","java","c++","c#","javascript","typescript","go","golang","rust","ruby","php","sql"],
		frameworks: ["fastapi","flask","django","starlette","react","node","express","spring",".net","pydantic","sqlalchemy","alembic"],
		databases: ["postgres","postgresql","sqlite","mysql","redis","mongodb","cassandra","oracle"],
		devops_tools: ["docker","kubernetes","k8s","jenkins","github actions","gitlab ci","git","terraform","ansible","helm","makefile","makefiles","linux"],
		testing_tools: ["pytest","junit","jest","selenium","cypress","testng"],
		cloud_platforms: ["aws","azure","gcp","google cloud","ibm cloud","ibmcloud"],
		security: ["oauth2","oidc","jwt","rbac","owasp","bandit","pip-audit","secrets","sso","tls","https"],
		practices: ["ci/cd","tdd","pair programming","agile","scrum","sprints","standups","code reviews","linting","mypy","pylint","ruff","black"],
		soft_skills: []
	};
	const softSkillHints = ["communication","problem-solving","ownership","collaboration","independent","time management","feedback","growth mindset","documentation","attention to detail"];
	const otherWhitelist = ["json-rpc","api gateway","message queues","service discovery","mdns","pub/sub"];

	function add(cat, key) {
		const norm = label[key] || key;
		if (!buckets[cat].includes(norm)) buckets[cat].push(norm);
	}

	for (const raw of items) {
		const text = String(raw || "").trim();
		if (!text) continue;
		if (marketingRx.test(text)) continue;
		const low = text.toLowerCase();

		// check each category tokens within this line
		let matchedAny = false;
		for (const cat of Object.keys(cats)) {
			for (const token of cats[cat]) {
				if (low.includes(token)) {
					add(cat, token);
					matchedAny = true;
				}
			}
		}
		// soft skills
		for (const hint of softSkillHints) {
			if (low.includes(hint)) {
				add("soft_skills", hint);
				matchedAny = true;
			}
		}
		// other tech (whitelisted patterns only)
		if (!matchedAny) {
			for (const tok of otherWhitelist) {
				if (low.includes(tok)) {
					const norm = tok === "json-rpc" ? "JSON-RPC" :
						tok === "api gateway" ? "API gateway" :
						tok === "message queues" ? "message queues" :
						tok === "service discovery" ? "service discovery" :
						tok === "mdns" ? "mDNS" :
						tok === "pub/sub" ? "pub/sub" : tok;
					if (!buckets.other_tech.includes(norm)) buckets.other_tech.push(norm);
				}
			}
		}
	}
	for (const key of Object.keys(buckets)) {
		buckets[key] = uniqList(buckets[key]);
	}
	return buckets;
}

function parseHardConstraints(text) {
	let minYears = null;
	let degree = "";
	let visa = "";

	const yearsRegexes = [
		/\b(\d+)\s*[-–]\s*(\d+)\s*years/i,
		/\b(\d+)\s*\+\s*years/i,
		/\b(\d+)\s*years/i,
	];
	for (const rx of yearsRegexes) {
		const m = text.match(rx);
		if (m) {
			if (m[1] && m[2]) {
				const a = parseInt(m[1], 10);
				const b = parseInt(m[2], 10);
				minYears = Math.min(a, b);
				break;
			}
			if (m[1]) {
				minYears = parseInt(m[1], 10);
				break;
			}
		}
	}

	// degree: capture the full phrase if present like "Bachelor's Degree" or similar
	const degreeLine = (text.match(/(required education|basic qualifications).*?$/im) || [])[0] || "";
	const degreeWord = text.match(/\b(bachelor|master|ph\.?d|bsc|msc)\b/i);
	if (degreeWord) {
		degree = degreeWord[0].toLowerCase() === "bsc" ? "Bachelor's Degree" :
			degreeWord[0].toLowerCase() === "msc" ? "Master's Degree" :
			degreeWord[0].toLowerCase().startsWith("ph") ? "PhD" :
			degreeWord[0][0].toUpperCase() + degreeWord[0].slice(1);
	}

	// visa/authorization constraints: scan per line and only include explicit mentions
	const constraints = [];
	for (const line of text.split(/\r?\n/)) {
		const l = line.trim();
		if (/\b(visa|sponsor|work authorization|work permit)\b/i.test(l) && /\b(must|require|no|not|need|eligible|eligibility)\b/i.test(l)) {
			constraints.push(normalize(l));
		}
	}
	visa = constraints.length ? constraints[0].slice(0, 200) : "";

	return { min_experience_years: Number.isFinite(minYears) ? minYears : null, degree_required: degree, citizenship_or_visa_constraints: visa };
}

function inferMeta(text, url, pageTitle) {
	const meta = {
		job_title: "",
		company: hostToCompany(url),
		location: "",
		seniority_level: "",
		employment_type: "",
		work_arrangement: "",
	};

	if (pageTitle) meta.job_title = pageTitle.split("|")[0].trim();

	// helper to capture field value up to next known label
	function captureAfter(labelRe) {
		const re = new RegExp(labelRe + "\\s+([\\s\\S]{1,120}?)\\b(?:Position type|Work arrangement|Area of work|City\\s*\\/|State\\s*\\/|Country|Travel required|Company|\\n|$)", "i");
		const m = text.match(re);
		return m && m[1] ? normalize(m[1]) : "";
	}

	// Employment type (e.g., "Regular", "Full-time")
	const emp = captureAfter("employment type");
	if (emp) meta.employment_type = emp;

	// Work arrangement
	const wa = captureAfter("work arrangement");
	if (wa) meta.work_arrangement = wa;

	// Seniority level (only explicit labels)
	const pos = captureAfter("position type");
	if (pos) {
		const allowed = ["Entry Level","Associate","Professional","Senior","Staff","Principal","Intern"];
		if (allowed.includes(pos)) meta.seniority_level = pos;
	}

	// Location: try to compose City, State/Province, Country
	let city = "", region = "", country = "";
	const cityM = text.match(/City\s*\/\s*Township\s*\/\s*Village\s+([A-Za-z .'-]{2,80}?)(?:\s+State\s*\/|$)/i);
	if (cityM && cityM[1]) city = normalize(cityM[1]);
	const regM = text.match(/State\s*\/\s*Province\s+([A-Za-z .'-]{2,80}?)(?:\s+Country|$)/i);
	if (regM && regM[1]) region = normalize(regM[1]);
	const countryM = text.match(/Country\s+([A-Za-z .'-]{2,80}?)(?:\s+Work arrangement|$)/i);
	if (countryM && countryM[1]) country = normalize(countryM[1]);
	const parts = [city, region, country].filter(Boolean);
	if (parts.length) meta.location = parts.join(", ");

	return meta;
}

function buildStructuredExtractionHeuristic(fullText, url, pageTitle) {
	const emptyBuckets = {
		languages: [], frameworks: [], databases: [], devops_tools: [], testing_tools: [], cloud_platforms: [], security: [], other_tech: [], practices: [], soft_skills: [],
	};

	// Start with generic responsibilities detection
	const basic = heuristicExtractListsFromText(fullText);
	let responsibilities = collectSectionBullets(fullText, [
		"responsibilities",
		"what you will do",
		"what you'll do",
		"core development",
		"code quality",
		"collaboration",
		"your role",
		"your role and responsibilities",
	]);
	// Also try substring collection near headings (handles inline bullets '•')
	if (responsibilities.length === 0) {
		responsibilities = collectBulletsAfter(fullText, /(your role and responsibilities|core development|code quality|collaboration)/i);
	}
	// Merge with basic heuristic and filter
	const mergedResponsibilities = filterResponsibilities(uniqList([...(basic.responsibilities || []), ...responsibilities]));

	let requiredFromSections = collectSectionBullets(fullText, [
		"required technical and professional expertise",
		"required skills",
		"basic qualifications",
		"must have",
		"minimum qualifications",
	]);
	if (requiredFromSections.length === 0) {
		requiredFromSections = collectBulletsAfter(fullText, /(required technical and professional expertise|required skills|basic qualifications|must have|minimum qualifications)/i);
	}
	// Strict: must-have comes only from explicit required sections
	const requiredItems = uniqList(requiredFromSections);

	let preferredItems = collectSectionBullets(fullText, [
		"preferred technical and professional experience",
		"preferred qualifications",
		"nice to have",
		"bonus",
	]);
	if (preferredItems.length === 0) {
		preferredItems = collectBulletsAfter(fullText, /(preferred technical and professional experience|preferred qualifications|nice to have|bonus)/i);
	}

	let techStack = collectSectionBullets(fullText, [
		"technology stack",
		"tech stack",
		"our tech stack",
	]);
	if (techStack.length === 0) {
		techStack = collectBulletsAfter(fullText, /(technology stack|tech stack|our tech stack)/i);
	}

	const domainFocus = [];
	const dfMap = [
		{ k: /ai infrastructure|ai\s*infrastructure/i, v: "AI infrastructure" },
		{ k: /\bllm|agentic/i, v: "LLM / agentic systems" },
		{ k: /\bmcp\b|model context protocol/i, v: "MCP gateways and A2A agents" },
		{ k: /cloud[-\s]?native|microservices/i, v: "Cloud-native, microservices" },
		{ k: /observability|telemetry|metrics|tracing/i, v: "Observability / telemetry" },
	];
	for (const { k, v } of dfMap) if (k.test(fullText)) domainFocus.push(v);

	const companyValues = [];
	const cvMap = [
		{ k: /growth minded|growth mindset/i, v: "Growth mindset" },
		{ k: /feedback/i, v: "Feedback culture" },
		{ k: /collaborat/i, v: "Collaboration" },
		{ k: /experiment/i, v: "Experimentation" },
		{ k: /diversity|inclusion/i, v: "Diversity & inclusion" },
	];
	for (const { k, v } of cvMap) if (k.test(fullText)) companyValues.push(v);

	const mhBuckets = bucketizeSkills(requiredItems);
	const ntBuckets = bucketizeSkills(preferredItems);

	// derive flat tech stack from buckets and explicit section (tools only, no practices/soft skills/marketing)
	const techFromBuckets = uniqList([
		...mhBuckets.languages, ...mhBuckets.frameworks, ...mhBuckets.databases, ...mhBuckets.devops_tools, ...mhBuckets.testing_tools,
		...mhBuckets.cloud_platforms, ...mhBuckets.security,
		...ntBuckets.languages, ...ntBuckets.frameworks, ...ntBuckets.databases, ...ntBuckets.devops_tools, ...ntBuckets.testing_tools,
		...ntBuckets.cloud_platforms, ...ntBuckets.security,
	]);
	const sectionBuckets = bucketizeSkills(techStack);
	const techFromSection = uniqList([
		...sectionBuckets.languages, ...sectionBuckets.frameworks, ...sectionBuckets.databases, ...sectionBuckets.devops_tools, ...sectionBuckets.testing_tools,
		...sectionBuckets.cloud_platforms, ...sectionBuckets.security,
	]);
	const tech_stack = uniqList([...techFromBuckets, ...techFromSection]);

	const hard = parseHardConstraints(fullText);
	const meta = inferMeta(fullText, url, pageTitle);

	// Move duplicates from nice_to_have to must_have if present in both (per rule)
	function promoteOverlaps(mh, nh) {
		const keys = ["languages","frameworks","databases","devops_tools","testing_tools","cloud_platforms","security","other_tech","practices","soft_skills"];
		for (const k of keys) {
			const mhSet = new Set(mh[k]);
			nh[k] = nh[k].filter((x) => !mhSet.has(x));
		}
	}
	promoteOverlaps(mhBuckets, ntBuckets);

	return {
		meta,
		responsibilities: mergedResponsibilities,
		must_have_skills: mhBuckets,
		nice_to_have_skills: ntBuckets,
		tech_stack,
		domain_focus: uniqList(domainFocus),
		company_values: uniqList(companyValues),
		hard_constraints: hard,
	};
}

app.post("/api/parse-job", async (req, res) => {
	try {
		const { url } = req.body || {};
		if (!url || !isValidUrl(url)) {
			return res.status(400).json({ success: false, error: "Invalid or missing URL." });
		}

		// 1) Fetch and extract text
		const html = await fetchPageHtml(url);
		const pageTitle = extractPageTitle(html);
		const text = extractCleanTextFromHtml(html);
		if (!text || text.length < 60) {
			return res.status(422).json({ success: false, error: "Unable to extract meaningful text from the page." });
		}

		// 2) GPT extraction (structured), with heuristic fallback
		let parsed = await callGptForExtraction(text, url);
		const isEmptyBuckets = (b) => {
			if (!b) return true;
			const keys = ["languages","frameworks","databases","devops_tools","testing_tools","cloud_platforms","security","other_tech","practices","soft_skills"];
			return keys.every((k) => !Array.isArray(b[k]) || b[k].length === 0);
		};
		const needsHeuristic =
			!parsed ||
			!Array.isArray(parsed.responsibilities) ||
			(parsed.responsibilities.length === 0 && isEmptyBuckets(parsed.must_have_skills) && isEmptyBuckets(parsed.nice_to_have_skills) && (!Array.isArray(parsed.tech_stack) || parsed.tech_stack.length === 0));
		if (needsHeuristic) {
			parsed = buildStructuredExtractionHeuristic(text, url, pageTitle);
		}

		// Normalize meta fields
		if (!parsed.meta) parsed.meta = inferMeta(text, url, pageTitle);
		if (!parsed.meta.job_title) {
			const pt = normalize(pageTitle);
			if (pt) parsed.meta.job_title = pt;
			const titleMatch = text.match(/##\s+([^\n]{6,120})/);
			if (!parsed.meta.job_title && titleMatch) parsed.meta.job_title = normalize(titleMatch[1]);
			parsed.meta.job_title = parsed.meta.job_title.split("|")[0].trim();
		}
		if (!parsed.meta.company) parsed.meta.company = hostToCompany(url) || (/ibm/i.test(text) ? "IBM" : "");

		// Post-parse normalization for buckets/tech/constraints
		function normalizeSkillsAndTech(p) {
			const mh = p.must_have_skills || {};
			const nh = p.nice_to_have_skills || {};
			const tech = Array.isArray(p.tech_stack) ? p.tech_stack : [];

			// 1) Move SQL from languages -> databases
			for (const bucket of [mh, nh]) {
				if (bucket.languages && bucket.databases) {
					const idx = bucket.languages.indexOf("SQL");
					if (idx >= 0) {
						bucket.languages.splice(idx, 1);
						if (!bucket.databases.includes("SQL")) bucket.databases.push("SQL");
					}
				}
			}

			// 2) Ensure PostgreSQL/SQLite are in must_have.databases if present in tech_stack
			for (const db of ["PostgreSQL", "SQLite"]) {
				if (tech.includes(db) && mh.databases && !mh.databases.includes(db)) {
					mh.databases.push(db);
				}
			}

			// 3) Move mypy from practices -> tech_stack
			for (const bucket of [mh, nh]) {
				if (bucket.practices) {
					const idx = bucket.practices.indexOf("mypy");
					if (idx >= 0) {
						bucket.practices.splice(idx, 1);
						if (!tech.includes("mypy")) tech.push("mypy");
					}
				}
			}

			// 4) Normalize unknown visa to ""
			const hc = p.hard_constraints || {};
			if (hc.citizenship_or_visa_constraints && /\(unknown\)|^unknown$/i.test(hc.citizenship_or_visa_constraints)) {
				hc.citizenship_or_visa_constraints = "";
			}

			p.tech_stack = uniqList(tech);
			p.must_have_skills = mh;
			p.nice_to_have_skills = nh;
			p.hard_constraints = hc;
			return p;
		}
		parsed = normalizeSkillsAndTech(parsed);

		// 3) Prepare Drive upload data
		const roleSafe = sanitize((parsed.meta.job_title || "Role").replace(/\s+/g, " ").trim()) || "Role";
		const companySafe = sanitize((parsed.meta.company || "Company").replace(/\s+/g, " ").trim()) || "Company";
		const folderName = `${companySafe}_${roleSafe}`.slice(0, 180);
		const fileBaseName = `${roleSafe}_jd`.slice(0, 180);
		const fileName = `${fileBaseName}.txt`;

		const fullPlainText = [
			`Title: ${parsed.meta.job_title || "(unknown)"}`,
			`Company: ${parsed.meta.company || "(unknown)"}`,
			`Location: ${parsed.meta.location || "(unknown)"}`,
			`URL: ${url}`,
			"",
			"--- FULL JOB DESCRIPTION TEXT ---",
			text,
			"",
			"--- PARSED JSON (Structured) ---",
			JSON.stringify(parsed, null, 2),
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
			parsed,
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


