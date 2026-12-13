import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { NextFunction, Request, Response } from "express";
import type { DB } from "./db.js";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
export const COOKIE = "sid";
const SESSION_MS = 1000 * 60 * 60 * 24 * 14;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `${salt.toString("hex")}:${key.toString("hex")}`;
}
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [s, k] = stored.split(":");
  const key = await scrypt(pw, Buffer.from(s, "hex"), 64);
  const expected = Buffer.from(k, "hex");
  return key.length === expected.length && timingSafeEqual(key, expected);
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function createSession(db: DB, userId: string): { token: string; maxAge: number } {
  const token = randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES (?,?,?)").run(sha(token), userId, Date.now() + SESSION_MS);
  return { token, maxAge: SESSION_MS };
}
export function destroySession(db: DB, token: string) {
  db.prepare("DELETE FROM sessions WHERE token_hash=?").run(sha(token));
}
export const newId = () => randomUUID();

declare module "express-serve-static-core" {
  interface Request {
    userId?: string;
  }
}

export function requireAuth(db: DB) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = req.cookies?.[COOKIE];
    if (typeof token === "string") {
      const row = db.prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash=?").get(sha(token)) as
        | { user_id: string; expires_at: number }
        | undefined;
      if (row && row.expires_at > Date.now()) {
        req.userId = row.user_id;
        return next();
      }
    }
    res.status(401).json({ error: "Not signed in" });
  };
}
