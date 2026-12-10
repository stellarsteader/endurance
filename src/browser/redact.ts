import { CREDENTIAL_NAME_SOURCE } from "../lib/credential-name";

const SECRET = "<redacted>";
// A guess for how many recently observed credential values to retain per tab.
const RECENT_SECRETS = 512;
const field = new RegExp(`${CREDENTIAL_NAME_SOURCE}|cookie|pass(?:word|wd)|one[-_]?time[-_]?code|^otp$|^cc[-_]|^session(?:[-_]?id)?$|[cx]srf`, "i");
export const credentialName = (name: string) => field.test(name) || /^(key|sig)$/i.test(name);
const encodedField = /([?&#;]|^)([\w%.[\]-]+)=([^&#;\s"'<>]*)/g;

export class Redactor {
  private values = new Set<string>();
  private echoes?: RegExp;

  remember(value: unknown) {
    if (typeof value !== "string" || !value || value === SECRET || value === encodeURIComponent(SECRET)) return;
    if (!this.values.delete(value)) this.echoes = undefined;
    this.values.add(value);
    if (this.values.size > RECENT_SECRETS) this.values.delete(this.values.keys().next().value!);
  }

  url(value: string) {
    if (value === "about:blank") return value;
    try {
      const url = new URL(value);
      if (!/^https?:$/.test(url.protocol)) return "[non-web URL]";
      this.remember(url.username);
      this.remember(url.password);
      url.username = "";
      url.password = "";
      for (const [key, content] of [...url.searchParams]) if (credentialName(key)) {
        this.remember(content);
        url.searchParams.set(key, SECRET);
      }
      url.hash = this.fields(url.hash);
      return url.href;
    } catch {
      return "[invalid URL]";
    }
  }

  headers(values: Record<string, unknown> = {}) {
    return Object.fromEntries(Object.entries(values).map(([key, value]) => {
      const text = String(value);
      if (!credentialName(key)) return [key, this.text(text)];
      this.remember(text);
      if (/authorization/i.test(key)) this.remember(text.replace(/^\S+\s+/, ""));
      if (/cookie/i.test(key)) for (const entry of text.split(/[;\n]/)) this.remember(entry.split("=").slice(1).join("=").trim());
      return [key, SECRET];
    }));
  }

  private fields(value: string) {
    return value.replace(encodedField, (whole, prefix: string, key: string, content: string) => {
      let name = key;
      try { name = decodeURIComponent(key); } catch {}
      if (!credentialName(name)) return whole;
      this.remember(content);
      try { this.remember(decodeURIComponent(content.replace(/\+/g, " "))); } catch {}
      return `${prefix}${key}=${SECRET}`;
    });
  }

  body(value: string) {
    try {
      const clean = (item: unknown): unknown => {
        if (Array.isArray(item)) return item.map(clean);
        if (!item || typeof item !== "object") return item;
        return Object.fromEntries(Object.entries(item).map(([key, content]) => {
          if (!credentialName(key)) return [key, clean(content)];
          if (typeof content === "string" || typeof content === "number") this.remember(String(content));
          return [key, SECRET];
        }));
      };
      return this.text(JSON.stringify(clean(JSON.parse(value))));
    } catch {
      return this.text(value);
    }
  }

  text(value: string) {
    let safe = this.fields(value.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (url) => this.url(url)));
    safe = safe.replace(/"([^"\\]+)"\s*:\s*("(?:\\.|[^"\\])*"|[-\d.]+|true|false|null)/g, (whole, key: string, content: string) => {
      if (!credentialName(key)) return whole;
      try { this.remember(String(JSON.parse(content))); } catch {}
      return `${JSON.stringify(key)}:${JSON.stringify(SECRET)}`;
    });
    safe = safe.replace(/^([\w-]+):[ \t]*(.+)$/gm, (whole, key: string, content: string) => {
      if (!credentialName(key)) return whole;
      this.remember(content);
      if (/authorization/i.test(key)) this.remember(content.replace(/^\S+\s+/, ""));
      return key + ": " + SECRET;
    });
    if (!this.values.size) return safe;
    if (!this.echoes) {
      const forms = [...new Set([...this.values].flatMap((secret) =>
        [secret, encodeURIComponent(secret.toWellFormed()), JSON.stringify(secret).slice(1, -1)]))].sort((a, b) => b.length - a.length);
      this.echoes = new RegExp(forms.map((value) => value.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")).join("|"), "g");
    }
    return safe.split(/(<redacted>|%3Credacted%3E)/gi).map((part, index) => index % 2 ? part : part.replace(this.echoes!, SECRET)).join("");
  }
}
