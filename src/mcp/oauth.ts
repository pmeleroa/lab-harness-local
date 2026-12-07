import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

/** Puerto por defecto del callback de OAuth. Fijo: el redirect_uri queda registrado con el cliente. */
export const DEFAULT_CALLBACK_PORT = 33418;

export interface OAuthOptions {
  callbackPort?: number;
  /** Cliente ya registrado en el servidor de autorización; sin él, registro dinámico. */
  clientId?: string;
  clientSecret?: string;
  scope?: string;
}

interface Stored {
  /** URL del servidor MCP: si cambia, lo guardado no vale. */
  url: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
}

/** Directorio de credenciales OAuth de MCP. Fuera del workspace: son del usuario, no del repo. */
export const oauthDir = () => path.join(os.homedir(), ".harness", "mcp-auth");

/**
 * Proveedor OAuth del SDK con las credenciales en `~/.harness/mcp-auth/<servidor>.json` (permisos 600).
 * `onRedirect` decide qué hacer con la URL de autorización: al arrancar se anota (el servidor queda pendiente de
 * `/mcp login`); en el login se abre en el navegador.
 */
export class FileOAuthProvider implements OAuthClientProvider {
  private readonly file: string;
  private readonly expectedState = randomBytes(16).toString("hex");

  constructor(
    server: string,
    private readonly url: string,
    private readonly o: OAuthOptions,
    private readonly onRedirect: (url: URL) => void | Promise<void>,
    dir = oauthDir(),
  ) {
    this.file = path.join(dir, `${server}.json`);
  }

  get redirectUrl(): string {
    return `http://127.0.0.1:${this.o.callbackPort ?? DEFAULT_CALLBACK_PORT}/callback`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "harness",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: this.o.clientSecret ? "client_secret_post" : "none",
      ...(this.o.scope ? { scope: this.o.scope } : {}),
    };
  }

  state(): string {
    return this.expectedState;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    if (this.o.clientId) return { client_id: this.o.clientId, ...(this.o.clientSecret ? { client_secret: this.o.clientSecret } : {}) };
    return this.read().clientInformation;
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.write({ clientInformation: info });
  }

  tokens(): OAuthTokens | undefined {
    return this.read().tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.write({ tokens });
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    await this.onRedirect(url);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.write({ codeVerifier });
  }

  codeVerifier(): string {
    const v = this.read().codeVerifier;
    if (!v) throw new Error("No PKCE code verifier saved");
    return v;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    const s = this.read();
    if (scope === "all" || scope === "client") delete s.clientInformation;
    if (scope === "all" || scope === "tokens") delete s.tokens;
    if (scope === "all" || scope === "verifier") delete s.codeVerifier;
    this.store(s);
  }

  /** Comprueba el `state` del callback contra el de esta autorización. */
  checkState(state: string | null): boolean {
    return state === this.expectedState;
  }

  private read(): Stored {
    try {
      const s = JSON.parse(readFileSync(this.file, "utf8")) as Stored;
      return s.url === this.url ? s : { url: this.url };
    } catch {
      return { url: this.url };
    }
  }

  private write(patch: Partial<Stored>): void {
    this.store({ ...this.read(), ...patch });
  }

  private store(s: Stored): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(this.file, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
    chmodSync(this.file, 0o600);
  }
}

/**
 * Espera el redirect del navegador en `127.0.0.1:<port>/callback` y devuelve el `code`. Comprueba el `state`.
 * `ready` resuelve cuando el servidor ya escucha; `code`, al llegar el callback (o falla al pasar `timeoutMs`).
 */
export function waitForCallback(port: number, checkState: (s: string | null) => boolean, timeoutMs = 5 * 60_000): { ready: Promise<void>; code: Promise<string>; close: () => void } {
  let resolveCode!: (c: string) => void;
  let rejectCode!: (e: Error) => void;
  const code = new Promise<string>((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });
  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (u.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const error = u.searchParams.get("error");
    const c = u.searchParams.get("code");
    if (error || !c || !checkState(u.searchParams.get("state"))) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Authorization failed. You can close this tab.");
      rejectCode(new Error(error ? `authorization denied: ${error}` : !c ? "no code in callback" : "state mismatch in callback"));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("Authorized. You can close this tab and go back to the harness.");
    resolveCode(c);
  });
  // El callback puede llegar (y fallar) antes de que nadie espere `code`: no es un rechazo sin manejar.
  code.catch(() => {});
  const timer = setTimeout(() => rejectCode(new Error(`no authorization after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
  const ready = new Promise<void>((res, rej) => {
    srv.once("error", rej);
    srv.listen(port, "127.0.0.1", () => res());
  });
  const close = () => {
    clearTimeout(timer);
    srv.close();
  };
  return { ready, code, close };
}
