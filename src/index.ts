#!/usr/bin/env node
/**
 * Serveur MCP LayerOne — DocX + Sign
 * ------------------------------------------------------------------
 * Expose les API DocX (génération de documents / PDF / Factur-X) et
 * Sign (signature électronique eIDAS / PAdES) de LayerOne aux agents
 * IA via le Model Context Protocol (transport stdio).
 *
 * Auth : header `X-API-Key`. Les clés viennent des variables
 * d'environnement DOCX_API_KEY (services DocX) et SIGN_API_KEY
 * (services Sign). JAMAIS de clé en dur.
 *
 * Endpoints fidèles aux sources de vérité du repo :
 *   - integrations/make/{docx,sign}/modules/*.json
 *   - integrations/openapi/{docx,sign}-openapi.yaml
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Configuration des services
// ---------------------------------------------------------------------------

const DOCX_BASE_URL = "https://docx.layerone.fr";
const SIGN_BASE_URL = "https://sign.layerone.fr";

const DOCX_API_KEY = process.env.DOCX_API_KEY ?? "";
const SIGN_API_KEY = process.env.SIGN_API_KEY ?? "";

// Aperçu base64 renvoyé aux agents (le binaire complet n'est jamais retourné brut).
const BASE64_PREVIEW_CHARS = 200;

type ServiceName = "docx" | "sign";

function baseUrl(service: ServiceName): string {
  return service === "docx" ? DOCX_BASE_URL : SIGN_BASE_URL;
}

function apiKey(service: ServiceName): string {
  return service === "docx" ? DOCX_API_KEY : SIGN_API_KEY;
}

function missingKeyMessage(service: ServiceName): string {
  const envVar = service === "docx" ? "DOCX_API_KEY" : "SIGN_API_KEY";
  return (
    `Clé API absente : la variable d'environnement ${envVar} n'est pas définie. ` +
    `Générez une clé sur https://dev.layerone.fr puis exposez-la au serveur MCP.`
  );
}

// ---------------------------------------------------------------------------
// Types de résultat MCP
// ---------------------------------------------------------------------------

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

function ok(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function fail(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function jsonResult(payload: unknown): ToolResult {
  return ok(JSON.stringify(payload, null, 2));
}

// ---------------------------------------------------------------------------
// Appel HTTP générique (fetch natif Node 18+)
// ---------------------------------------------------------------------------

interface RequestOptions {
  service: ServiceName;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  /** Corps form-urlencoded (DocX render-*). */
  form?: Record<string, string | undefined>;
  /** Corps JSON (Sign). */
  json?: unknown;
}

interface ParsedResponse {
  status: number;
  ok: boolean;
  contentType: string;
  /** Présent si la réponse est du JSON. */
  body?: unknown;
  /** Présent si la réponse est binaire (PDF/DOCX). */
  binary?: Buffer;
  /** Texte brut si ni JSON ni binaire. */
  text?: string;
}

async function callApi(
  opts: RequestOptions,
): Promise<ParsedResponse | ToolResult> {
  const key = apiKey(opts.service);
  if (!key) {
    return fail(missingKeyMessage(opts.service));
  }

  const url = `${baseUrl(opts.service)}${opts.path}`;
  const headers: Record<string, string> = { "X-API-Key": key };

  let requestBody: string | undefined;
  if (opts.form) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(opts.form)) {
      if (value !== undefined && value !== "") params.append(name, value);
    }
    requestBody = params.toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  } else if (opts.json !== undefined) {
    requestBody = JSON.stringify(opts.json);
    headers["Content-Type"] = "application/json";
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: opts.method,
      headers,
      body: requestBody,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return fail(`Échec de connexion à ${url} : ${reason}`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  const parsed: ParsedResponse = {
    status: response.status,
    ok: response.ok,
    contentType,
  };

  if (contentType.includes("application/json")) {
    try {
      parsed.body = JSON.parse(buffer.toString("utf8"));
    } catch {
      parsed.text = buffer.toString("utf8");
    }
  } else if (isBinaryContentType(contentType)) {
    parsed.binary = buffer;
  } else {
    parsed.text = buffer.toString("utf8");
  }

  return parsed;
}

function isBinaryContentType(contentType: string): boolean {
  return (
    contentType.includes("application/pdf") ||
    contentType.includes("officedocument.wordprocessingml.document") ||
    contentType.includes("application/octet-stream")
  );
}

/** Vrai si l'objet retourné est une erreur MCP (court-circuit). */
function isToolResult(value: ParsedResponse | ToolResult): value is ToolResult {
  return (value as ToolResult).content !== undefined;
}

/** Construit un message d'erreur lisible à partir d'une réponse non-2xx. */
function errorFromResponse(res: ParsedResponse): string {
  let detail = "";
  if (res.body && typeof res.body === "object" && res.body !== null) {
    const maybeDetail = (res.body as Record<string, unknown>).detail;
    if (typeof maybeDetail === "string") detail = maybeDetail;
    else detail = JSON.stringify(res.body);
  } else if (res.text) {
    detail = res.text.slice(0, 500);
  }
  return `Erreur HTTP ${res.status}${detail ? ` : ${detail}` : ""}`;
}

/**
 * Pour un téléchargement binaire : renvoie un résumé + un aperçu base64
 * tronqué (jamais le binaire complet, conformément aux bonnes pratiques MCP).
 */
function binarySummary(
  res: ParsedResponse,
  label: string,
  filename?: string,
): ToolResult {
  const buf = res.binary!;
  const fullBase64 = buf.toString("base64");
  const preview = fullBase64.slice(0, BASE64_PREVIEW_CHARS);
  const summary = {
    type: label,
    filename: filename ?? null,
    content_type: res.contentType,
    size_bytes: buf.length,
    base64_preview: `${preview}${fullBase64.length > BASE64_PREVIEW_CHARS ? "… (tronqué)" : ""}`,
    note:
      "Fichier binaire reçu. Aperçu base64 tronqué ci-dessus. Le binaire complet " +
      "n'est pas renvoyé dans la conversation ; relancez la génération côté application " +
      "pour récupérer le fichier entier.",
  };
  return jsonResult(summary);
}

// ---------------------------------------------------------------------------
// Serveur MCP
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "layerone-mcp",
  version: "1.0.0",
});

// ===========================================================================
// Outils DocX
// ===========================================================================

// 1) Générer une facture Factur-X — POST /render-facturx (form-urlencoded)
server.registerTool(
  "docx_render_facturx",
  {
    title: "DocX — Générer une facture Factur-X",
    description:
      "Génère une facture électronique conforme à la réforme 2026 (Factur-X / PDF-A3) " +
      "à partir d'un modèle déposé et de données JSON. Renvoie un résumé du PDF généré " +
      "(taille + aperçu base64 tronqué).",
    inputSchema: {
      template_id: z.string().describe("ID d'un modèle déjà déposé sur DocX."),
      json_data: z
        .string()
        .describe(
          'Données de la facture au format chaîne JSON, ex : {"Npiece":"F2026-001","client":"ACME","total":1200}.',
        ),
      output_filename: z
        .string()
        .optional()
        .describe("Nom du fichier PDF généré (défaut : facture.pdf)."),
    },
  },
  async ({ template_id, json_data, output_filename }) => {
    const filename = output_filename ?? "facture.pdf";
    const res = await callApi({
      service: "docx",
      method: "POST",
      path: "/render-facturx",
      form: { template_id, json_data, output_filename: filename },
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    if (res.binary)
      return binarySummary(res, "facture Factur-X (PDF/A-3)", filename);
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 2) Générer un document (PDF ou DOCX) — POST /render-document (form-urlencoded)
server.registerTool(
  "docx_render_document",
  {
    title: "DocX — Générer un document",
    description:
      "Génère un document (PDF ou DOCX) — devis, contrat, attestation — à partir d'un " +
      "modèle déposé et de données JSON. Renvoie un résumé du fichier généré.",
    inputSchema: {
      template_id: z.string().describe("ID d'un modèle déjà déposé sur DocX."),
      json_data: z
        .string()
        .describe(
          'Données du document au format chaîne JSON, ex : {"client":"ACME","date":"2026-01-15","total":1200}.',
        ),
      output_format: z
        .enum(["pdf", "docx"])
        .optional()
        .describe("Format de sortie (défaut : pdf)."),
      output_filename: z
        .string()
        .optional()
        .describe("Nom du fichier généré (défaut : document.pdf)."),
    },
  },
  async ({ template_id, json_data, output_format, output_filename }) => {
    const format = output_format ?? "pdf";
    const filename = output_filename ?? `document.${format}`;
    const res = await callApi({
      service: "docx",
      method: "POST",
      path: "/render-document",
      form: {
        template_id,
        json_data,
        output_format: format,
        output_filename: filename,
      },
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    if (res.binary)
      return binarySummary(res, `document généré (${format})`, filename);
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 3) Lister / trouver les modèles — GET /client/templates (filtre par nom côté client)
server.registerTool(
  "docx_list_templates",
  {
    title: "DocX — Lister les modèles",
    description:
      "Liste les modèles Word déposés pour la clé API. Un filtre optionnel par nom " +
      "(contient le texte) est appliqué côté client à partir de la liste retournée.",
    inputSchema: {
      name: z
        .string()
        .optional()
        .describe(
          "Filtre optionnel : ne garde que les modèles dont le nom contient ce texte.",
        ),
    },
  },
  async ({ name }) => {
    const res = await callApi({
      service: "docx",
      method: "GET",
      path: "/client/templates",
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));

    const body = res.body as
      | { templates?: Array<Record<string, unknown>> }
      | undefined;
    let templates = body?.templates ?? [];
    if (name && name.trim() !== "") {
      const needle = name.toLowerCase();
      templates = templates.filter((t) =>
        String(t.name ?? "")
          .toLowerCase()
          .includes(needle),
      );
    }
    return jsonResult({ count: templates.length, templates });
  },
);

// 4) Déposer un modèle — POST /client/templates (multipart/form-data)
server.registerTool(
  "docx_upload_template",
  {
    title: "DocX — Déposer un modèle",
    description:
      "Dépose un modèle Word (.docx) sur le compte pour le réutiliser ensuite par son ID. " +
      "Retourne l'ID du modèle et les balises {{ ... }} détectées. Le fichier est fourni " +
      "encodé en base64.",
    inputSchema: {
      template_base64: z
        .string()
        .describe("Contenu du fichier .docx encodé en base64."),
      template_name: z
        .string()
        .optional()
        .describe("Nom du fichier modèle (défaut : template.docx)."),
    },
  },
  async ({ template_base64, template_name }) => {
    const filename = template_name ?? "template.docx";
    const res = await uploadTemplateMultipart(
      "POST",
      "/client/templates",
      template_base64,
      filename,
    );
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 5) Mettre à jour un modèle — PUT /client/templates/{id} (multipart/form-data)
server.registerTool(
  "docx_update_template",
  {
    title: "DocX — Mettre à jour un modèle",
    description:
      "Remplace un modèle existant par une nouvelle version (.docx). L'ancienne version " +
      "est automatiquement archivée (rollback possible).",
    inputSchema: {
      template_id: z.string().describe("ID du modèle à mettre à jour."),
      template_base64: z
        .string()
        .describe("Nouveau fichier .docx encodé en base64."),
      template_name: z
        .string()
        .optional()
        .describe("Nom du fichier (défaut : template.docx)."),
    },
  },
  async ({ template_id, template_base64, template_name }) => {
    const filename = template_name ?? "template.docx";
    const res = await uploadTemplateMultipart(
      "PUT",
      `/client/templates/${encodeURIComponent(template_id)}`,
      template_base64,
      filename,
    );
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 6) Télécharger un modèle — GET /client/templates/{id} (binaire)
server.registerTool(
  "docx_download_template",
  {
    title: "DocX — Télécharger un modèle",
    description:
      "Télécharge le fichier .docx d'un modèle déposé. Renvoie un résumé du fichier " +
      "(taille + aperçu base64 tronqué).",
    inputSchema: {
      template_id: z.string().describe("ID du modèle à télécharger."),
    },
  },
  async ({ template_id }) => {
    const res = await callApi({
      service: "docx",
      method: "GET",
      path: `/client/templates/${encodeURIComponent(template_id)}`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    if (res.binary)
      return binarySummary(res, "modèle (.docx)", `${template_id}.docx`);
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 7) Supprimer un modèle — DELETE /client/templates/{id}
server.registerTool(
  "docx_delete_template",
  {
    title: "DocX — Supprimer un modèle",
    description:
      "Supprime définitivement un modèle et tout son historique de versions. Action irréversible.",
    inputSchema: {
      template_id: z.string().describe("ID du modèle à supprimer."),
    },
  },
  async ({ template_id }) => {
    const res = await callApi({
      service: "docx",
      method: "DELETE",
      path: `/client/templates/${encodeURIComponent(template_id)}`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 8) Lister les versions d'un modèle — GET /client/templates/{id}/versions
server.registerTool(
  "docx_list_template_versions",
  {
    title: "DocX — Lister les versions d'un modèle",
    description: "Liste l'historique des versions archivées d'un modèle.",
    inputSchema: {
      template_id: z.string().describe("ID du modèle."),
    },
  },
  async ({ template_id }) => {
    const res = await callApi({
      service: "docx",
      method: "GET",
      path: `/client/templates/${encodeURIComponent(template_id)}/versions`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 9) Télécharger une version archivée — GET /client/templates/{id}/versions/{version_id} (binaire)
server.registerTool(
  "docx_download_template_version",
  {
    title: "DocX — Télécharger une version de modèle",
    description:
      "Télécharge le fichier .docx d'une version archivée d'un modèle. Renvoie un résumé " +
      "du fichier (taille + aperçu base64 tronqué).",
    inputSchema: {
      template_id: z.string().describe("ID du modèle."),
      version_id: z
        .number()
        .int()
        .describe("ID numérique de la version archivée."),
    },
  },
  async ({ template_id, version_id }) => {
    const res = await callApi({
      service: "docx",
      method: "GET",
      path: `/client/templates/${encodeURIComponent(template_id)}/versions/${version_id}`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    if (res.binary)
      return binarySummary(
        res,
        "version de modèle (.docx)",
        `${template_id}-v${version_id}.docx`,
      );
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 10) Restaurer une version — POST /client/templates/{id}/restore/{version_id}
server.registerTool(
  "docx_restore_template_version",
  {
    title: "DocX — Restaurer une version de modèle",
    description:
      "Restaure une version archivée comme version active du modèle. La version courante " +
      "est archivée avant écrasement.",
    inputSchema: {
      template_id: z.string().describe("ID du modèle."),
      version_id: z
        .number()
        .int()
        .describe("ID numérique de la version à restaurer."),
    },
  },
  async ({ template_id, version_id }) => {
    const res = await callApi({
      service: "docx",
      method: "POST",
      path: `/client/templates/${encodeURIComponent(template_id)}/restore/${version_id}`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 11) Quota & usage — GET /usage-stats
server.registerTool(
  "docx_get_usage_stats",
  {
    title: "DocX — Consulter le quota et l'usage",
    description:
      "Retourne le plan, le quota (limite / utilisé / restant) et les statistiques d'usage " +
      "de la clé API DocX.",
    inputSchema: {},
  },
  async () => {
    const res = await callApi({
      service: "docx",
      method: "GET",
      path: "/usage-stats",
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

/**
 * Construit et envoie une requête multipart/form-data pour déposer / mettre à
 * jour un modèle DocX. Le champ de fichier est `template`, avec le content-type
 * .docx (comme dans les modules Make upload-template / update-template).
 */
async function uploadTemplateMultipart(
  method: "POST" | "PUT",
  path: string,
  base64: string,
  filename: string,
): Promise<ParsedResponse | ToolResult> {
  const key = apiKey("docx");
  if (!key) return fail(missingKeyMessage("docx"));

  let fileBytes: Uint8Array<ArrayBuffer>;
  try {
    const decoded = Buffer.from(base64, "base64");
    // Recopie dans un ArrayBuffer "propre" (jamais SharedArrayBuffer) pour BlobPart.
    const ab = new ArrayBuffer(decoded.length);
    fileBytes = new Uint8Array(ab);
    fileBytes.set(decoded);
  } catch {
    return fail("Le champ template_base64 n'est pas un base64 valide.");
  }

  const form = new FormData();
  const blob = new Blob([fileBytes], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  form.append("template", blob, filename);

  const url = `${baseUrl("docx")}${path}`;
  let response: Response;
  try {
    // Pas de Content-Type manuel : fetch ajoute la boundary multipart lui-même.
    response = await fetch(url, {
      method,
      headers: { "X-API-Key": key },
      body: form,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return fail(`Échec de connexion à ${url} : ${reason}`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  const raw = Buffer.from(await response.arrayBuffer());
  const parsed: ParsedResponse = {
    status: response.status,
    ok: response.ok,
    contentType,
  };
  if (contentType.includes("application/json")) {
    try {
      parsed.body = JSON.parse(raw.toString("utf8"));
    } catch {
      parsed.text = raw.toString("utf8");
    }
  } else {
    parsed.text = raw.toString("utf8");
  }
  return parsed;
}

// ===========================================================================
// Outils Sign
// ===========================================================================

// 1) Envoyer un document à signer — POST /v1/documents/send (JSON)
server.registerTool(
  "sign_send_for_signature",
  {
    title: "Sign — Envoyer un document à signer",
    description:
      "Envoie un PDF à signer électroniquement (eIDAS / PAdES). Crée la demande et envoie " +
      "l'email d'invitation au signataire. Le PDF est fourni encodé en base64.",
    inputSchema: {
      pdf_base64: z
        .string()
        .describe("Contenu du document PDF encodé en base64."),
      document_name: z.string().describe("Nom du document."),
      signer_email: z.string().email().describe("Email du signataire."),
      signer_name: z.string().describe("Nom du signataire."),
      signer_role: z
        .string()
        .optional()
        .describe("Rôle du signataire (défaut : Client)."),
      signer_phone: z
        .string()
        .optional()
        .describe(
          "Téléphone du signataire au format international (+33…), requis seulement pour l'OTP SMS.",
        ),
      note: z
        .string()
        .optional()
        .describe("Message d'accompagnement adressé au signataire."),
      expiry_days: z
        .number()
        .int()
        .optional()
        .describe("Délai d'expiration de la demande en jours (défaut : 30)."),
      company_name: z
        .string()
        .optional()
        .describe("Nom de la société affichée au signataire."),
    },
  },
  async ({
    pdf_base64,
    document_name,
    signer_email,
    signer_name,
    signer_role,
    signer_phone,
    note,
    expiry_days,
    company_name,
  }) => {
    const signer: Record<string, string> = {
      name: signer_name,
      email: signer_email,
      role: signer_role ?? "Client",
    };
    if (signer_phone) signer.phone = signer_phone;

    const payload: Record<string, unknown> = {
      pdf_base64,
      document_name,
      signers: [signer],
      expiry_days: expiry_days ?? 30,
    };
    if (note) payload.note = note;
    if (company_name) payload.company_name = company_name;

    const res = await callApi({
      service: "sign",
      method: "POST",
      path: "/v1/documents/send",
      json: payload,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 2) Détecter les champs de signature — POST /v1/documents/detect-fields (JSON)
server.registerTool(
  "sign_detect_fields",
  {
    title: "Sign — Détecter les champs de signature",
    description:
      "Analyse un PDF et retourne les emplacements de signature balisés ([[...]]) détectés, " +
      "avant de l'envoyer à la signature. Le PDF est fourni encodé en base64.",
    inputSchema: {
      pdf_base64: z
        .string()
        .describe("Contenu du document PDF encodé en base64."),
    },
  },
  async ({ pdf_base64 }) => {
    const res = await callApi({
      service: "sign",
      method: "POST",
      path: "/v1/documents/detect-fields",
      json: { pdf_base64 },
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 3) Consulter le statut — GET /v1/documents/{id}
server.registerTool(
  "sign_get_document_status",
  {
    title: "Sign — Consulter le statut d'une signature",
    description:
      "Consulte l'état d'avancement d'une demande de signature (en attente, signé, refusé…).",
    inputSchema: {
      document_id: z.string().describe("ID du document de signature."),
    },
  },
  async ({ document_id }) => {
    const res = await callApi({
      service: "sign",
      method: "GET",
      path: `/v1/documents/${encodeURIComponent(document_id)}`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 4) Télécharger le document signé — GET /v1/documents/{id}/download (JSON avec pdf_base64)
server.registerTool(
  "sign_download_signed_document",
  {
    title: "Sign — Télécharger le document signé",
    description:
      "Récupère le PDF final signé (signature PAdES qualifiée + certificat de preuve intégré). " +
      "Disponible une fois le document complété. Renvoie un résumé (titre, taille, aperçu base64 tronqué).",
    inputSchema: {
      document_id: z.string().describe("ID du document de signature."),
    },
  },
  async ({ document_id }) => {
    const res = await callApi({
      service: "sign",
      method: "GET",
      path: `/v1/documents/${encodeURIComponent(document_id)}/download`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));

    const body = res.body as
      | { title?: string; size_bytes?: number; pdf_base64?: string }
      | undefined;
    if (body?.pdf_base64) {
      const full = body.pdf_base64;
      const preview = full.slice(0, BASE64_PREVIEW_CHARS);
      return jsonResult({
        document_id,
        title: body.title ?? null,
        size_bytes: body.size_bytes ?? Buffer.from(full, "base64").length,
        base64_preview: `${preview}${full.length > BASE64_PREVIEW_CHARS ? "… (tronqué)" : ""}`,
        note:
          "PDF signé reçu (base64). Aperçu tronqué ci-dessus ; le binaire complet n'est " +
          "pas renvoyé dans la conversation.",
      });
    }
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 5) Envoyer un code OTP par SMS — POST /v1/otp/request (JSON)
server.registerTool(
  "sign_send_otp",
  {
    title: "Sign — Envoyer un code de vérification (SMS)",
    description:
      "Envoie un code OTP par SMS au signataire pour vérifier son identité avant la signature.",
    inputSchema: {
      document_id: z.string().describe("ID du document."),
      signer_email: z.string().email().describe("Email du signataire."),
      signer_phone: z
        .string()
        .describe("Téléphone du signataire au format international (+33…)."),
      document_name: z
        .string()
        .optional()
        .describe("Nom du document (affiché dans le SMS)."),
    },
  },
  async ({ document_id, signer_email, signer_phone, document_name }) => {
    const payload: Record<string, unknown> = {
      document_id,
      signer_email,
      signer_phone,
    };
    if (document_name) payload.document_name = document_name;

    const res = await callApi({
      service: "sign",
      method: "POST",
      path: "/v1/otp/request",
      json: payload,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 6) Vérifier le code OTP — POST /v1/otp/verify (JSON)
server.registerTool(
  "sign_verify_otp",
  {
    title: "Sign — Vérifier un code de vérification (SMS)",
    description:
      "Valide le code OTP saisi par le signataire et retourne l'URL de signature si le code est correct.",
    inputSchema: {
      document_id: z.string().describe("ID du document."),
      signer_email: z.string().email().describe("Email du signataire."),
      code: z.string().describe("Code reçu par SMS."),
    },
  },
  async ({ document_id, signer_email, code }) => {
    const res = await callApi({
      service: "sign",
      method: "POST",
      path: "/v1/otp/verify",
      json: { document_id, signer_email, code },
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 7) Vérifier l'intégrité de la signature — GET /v1/documents/{id}/validate
server.registerTool(
  "sign_validate_signature",
  {
    title: "Sign — Vérifier l'intégrité de la signature",
    description:
      "Vérifie cryptographiquement que la signature PAdES du document est intègre et valide.",
    inputSchema: {
      document_id: z.string().describe("ID du document de signature."),
    },
  },
  async ({ document_id }) => {
    const res = await callApi({
      service: "sign",
      method: "GET",
      path: `/v1/documents/${encodeURIComponent(document_id)}/validate`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 8) Récupérer le certificat de preuve — GET /v1/documents/{id}/audit
server.registerTool(
  "sign_get_audit_certificate",
  {
    title: "Sign — Récupérer le certificat de preuve",
    description:
      "Récupère le certificat de preuve juridique complet : qui a signé, depuis quelle IP, " +
      "à quelle heure, avec la chaîne de hachage cryptographique.",
    inputSchema: {
      document_id: z.string().describe("ID du document de signature."),
    },
  },
  async ({ document_id }) => {
    const res = await callApi({
      service: "sign",
      method: "GET",
      path: `/v1/documents/${encodeURIComponent(document_id)}/audit`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// 9) Annuler une demande de signature — DELETE /v1/documents/{id}
server.registerTool(
  "sign_cancel_document",
  {
    title: "Sign — Annuler une demande de signature",
    description:
      "Annule une demande de signature encore en cours. Impossible si le document est déjà signé.",
    inputSchema: {
      document_id: z
        .string()
        .describe("ID du document de signature à annuler."),
    },
  },
  async ({ document_id }) => {
    const res = await callApi({
      service: "sign",
      method: "DELETE",
      path: `/v1/documents/${encodeURIComponent(document_id)}`,
    });
    if (isToolResult(res)) return res;
    if (!res.ok) return fail(errorFromResponse(res));
    return jsonResult(res.body ?? res.text ?? {});
  },
);

// ---------------------------------------------------------------------------
// Démarrage (transport stdio)
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Logs sur stderr uniquement (stdout est réservé au protocole MCP).
  console.error("Serveur MCP LayerOne (DocX + Sign) démarré sur stdio.");
}

main().catch((err) => {
  console.error("Erreur fatale au démarrage du serveur MCP LayerOne :", err);
  process.exit(1);
});
