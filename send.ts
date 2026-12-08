// The morning reminder's sender. GitHub runs it every hour
// (.github/workflows/reminders.yml); it finds each device whose chosen hour
// it now is, in that device's own time zone, and sends "N steps today"
// through Firebase Cloud Messaging.
//
// It reads reminders/<user> in Firestore as a bot account the security rules
// let read only that, and sends with a key that can only send notifications.
// The run's log is public, so it prints counts only, never ids or addresses.
//
// Run with Node 24 or newer, which runs TypeScript directly:
//   node reminders/send.ts          sends to devices whose hour it is
//   node reminders/send.ts --all    sends to every device now (a test)

import { Buffer } from "node:buffer";
import { createSign } from "node:crypto";
import process from "node:process";

// Public, like the app's own copy in src/firebaseConfig.ts.
const PROJECT_ID = "prompt-toolkit-a5451";
const API_KEY = "AIzaSyBOOnRS68LGwhyYVz7oxzHxMkxLrhz7mGo";

export interface ReminderDevice {
  token: string;
  hour: number;
  timeZone: string;
}

export interface Person {
  counts: Record<string, number>;
  devices: ReminderDevice[];
}

export interface Reminder {
  token: string;
  title: string;
  body: string;
}

// The part of a Firestore document (as its REST API sends it) the sender reads.
interface FirestoreValue {
  integerValue?: string;
  stringValue?: string;
  mapValue?: { fields?: Record<string, FirestoreValue> };
}
export interface FirestoreDocument {
  fields?: Record<string, FirestoreValue>;
}

// Anything missing or malformed is skipped rather than stopping the run.
export function readPerson(document: FirestoreDocument): Person {
  const counts: Record<string, number> = {};
  for (const [date, value] of Object.entries(document.fields?.counts?.mapValue?.fields ?? {})) {
    const count = Number(value.integerValue);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isInteger(count) && count >= 0) {
      counts[date] = count;
    }
  }
  const devices: ReminderDevice[] = [];
  for (const [token, value] of Object.entries(document.fields?.devices?.mapValue?.fields ?? {})) {
    const fields = value.mapValue?.fields ?? {};
    const hour = Number(fields.hour?.integerValue);
    const timeZone = fields.timeZone?.stringValue;
    if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && typeof timeZone === "string") {
      devices.push({ token, hour, timeZone });
    }
  }
  return { counts, devices };
}

// The date ("2026-12-05") and hour (0–23) it is now in a time zone, or
// undefined for a time zone this computer doesn't know.
export function localTime(now: Date, timeZone: string): { date: string; hour: number } | undefined {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(now)
        .map((part) => [part.type, part.value]),
    );
    return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
  } catch {
    return undefined;
  }
}

export function reminderText(steps: number): { title: string; body: string } {
  if (steps === 0) {
    return { title: "Nothing planned today", body: "Today's plan has no steps. Open StepWise to plan ahead." };
  }
  return { title: `${steps} ${steps === 1 ? "step" : "steps"} today`, body: "Open StepWise to see today's plan." };
}

// Who gets a reminder now: devices whose hour it is and whose day has steps.
// With everyone, every device gets one now, even on a day with none (a test).
export function dueReminders(people: Person[], now: Date, everyone = false): Reminder[] {
  const reminders: Reminder[] = [];
  for (const person of people) {
    for (const device of person.devices) {
      const local = localTime(now, device.timeZone);
      if (!local || (!everyone && local.hour !== device.hour)) {
        continue;
      }
      const steps = person.counts[local.date] ?? 0;
      if (steps > 0 || everyone) {
        reminders.push({ token: device.token, ...reminderText(steps) });
      }
    }
  }
  return reminders;
}

async function postJson(url: string, body: unknown, token?: string): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    // The status only: the body can echo addresses back.
    throw new Error(`${new URL(url).host} answered ${response.status}`);
  }
  return response.json();
}

// Signs in as the bot, which the rules let read reminders/.
async function signInBot(email: string, password: string): Promise<string> {
  const result = (await postJson(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    email,
    password,
    returnSecureToken: true,
  })) as { idToken: string };
  return result.idToken;
}

async function loadPeople(idToken: string): Promise<Person[]> {
  const people: Person[] = [];
  let pageToken = "";
  do {
    const url = new URL(`https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/reminders`);
    url.searchParams.set("pageSize", "300");
    if (pageToken) {
      url.searchParams.set("pageToken", pageToken);
    }
    const response = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
    if (!response.ok) {
      throw new Error(`Firestore answered ${response.status}`);
    }
    const page = (await response.json()) as { documents?: FirestoreDocument[]; nextPageToken?: string };
    people.push(...(page.documents ?? []).map(readPerson));
    pageToken = page.nextPageToken ?? "";
  } while (pageToken);
  return people;
}

// A short-lived pass for sending, from the send-only service account's key.
async function messagingAccessToken(serviceAccount: { client_email: string; private_key: string }): Promise<string> {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 600,
  })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(serviceAccount.private_key, "base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }),
  });
  if (!response.ok) {
    throw new Error(`Google sign-in for sending answered ${response.status}`);
  }
  return ((await response.json()) as { access_token: string }).access_token;
}

// Sent as data, which the app's offline helper (public/sw.js) shows.
async function send(reminder: Reminder, accessToken: string): Promise<void> {
  await postJson(
    `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`,
    {
      message: {
        token: reminder.token,
        data: { title: reminder.title, body: reminder.body },
        webpush: { headers: { Urgency: "high", TTL: "3600" } },
      },
    },
    accessToken,
  );
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} isn't set (a GitHub secret).`);
  }
  return value;
}

async function main() {
  const everyone = process.argv.includes("--all");
  const idToken = await signInBot(required("BOT_EMAIL"), required("BOT_PASSWORD"));
  const people = await loadPeople(idToken);
  const due = dueReminders(people, new Date(), everyone);
  const devices = people.reduce((total, person) => total + person.devices.length, 0);
  console.log(`${people.length} people, ${devices} devices, ${due.length} reminders due${everyone ? " (sending to all)" : ""}.`);
  if (due.length === 0) {
    return;
  }
  const accessToken = await messagingAccessToken(
    JSON.parse(required("FCM_SERVICE_ACCOUNT")) as { client_email: string; private_key: string },
  );
  const results = await Promise.allSettled(due.map((reminder) => send(reminder, accessToken)));
  const failed = results.filter((result) => result.status === "rejected").length;
  // A device that removed StepWise or turned notifications off stops
  // accepting them; that's a failure here, but not a broken run.
  console.log(`Sent ${due.length - failed}, failed ${failed}.`);
}

if (process.argv[1]?.endsWith("send.ts")) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "The run failed.");
    process.exitCode = 1;
  });
}
