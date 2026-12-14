// Function URL behind the Approve/Reject links in the email.
// GET only shows a confirmation page, because mail scanners and link previewers fetch GET links without a human.
// The decision is sent only by POST, from the button on that page. The task token in the URL is the credential.
import { SFNClient, SendTaskFailureCommand, SendTaskSuccessCommand } from "@aws-sdk/client-sfn";

const sfn = new SFNClient({});

interface UrlEvent {
  requestContext?: { http?: { method?: string } };
  queryStringParameters?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
}

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (title: string, body: string, status = 200) => ({
  statusCode: status,
  headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:system-ui;max-width:34rem;margin:3rem auto;padding:0 1rem"><h1>${esc(title)}</h1>${body}</body>`,
});

export function confirmPage(decision: string, token: string) {
  const approve = decision === "approve";
  return page(
    approve ? "Approve the read replica?" : "Reject this remediation?",
    `<p>${approve ? "This creates an RDS read replica (billed while it exists) and points the orders-api service at it." : "Nothing will be changed."}</p>
<form method="POST"><input type="hidden" name="decision" value="${esc(decision)}"><input type="hidden" name="token" value="${esc(token)}">
<button style="font-size:1.1rem;padding:.6rem 1.2rem">${approve ? "Yes, approve" : "Yes, reject"}</button></form>`,
  );
}

export const handler = async (event: UrlEvent) => {
  const method = event.requestContext?.http?.method ?? "GET";
  if (method === "GET") {
    const { decision, token } = event.queryStringParameters ?? {};
    if (!token || (decision !== "approve" && decision !== "reject")) return page("Invalid link", "<p>This link is incomplete.</p>", 400);
    return confirmPage(decision, token);
  }
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString() : (event.body ?? "");
  const form = new URLSearchParams(raw);
  const decision = form.get("decision");
  const token = form.get("token");
  if (!token || (decision !== "approve" && decision !== "reject")) return page("Invalid request", "<p>Nothing was changed.</p>", 400);
  try {
    if (decision === "approve") await sfn.send(new SendTaskSuccessCommand({ taskToken: token, output: JSON.stringify({ decision: "approved" }) }));
    else await sfn.send(new SendTaskFailureCommand({ taskToken: token, error: "Rejected", cause: "Rejected by a human reviewer" }));
    console.log(JSON.stringify({ msg: "decision recorded", decision }));
    return page(decision === "approve" ? "Approved" : "Rejected", `<p>${decision === "approve" ? "The workflow is continuing. You will get an email when it finishes." : "The workflow has stopped. Nothing was changed."}</p>`);
  } catch (e) {
    const name = e instanceof Error ? e.name : "Error";
    console.error(JSON.stringify({ msg: "decision failed", name }));
    return page("Could not record the decision", `<p>${name === "TaskTimedOut" || name === "InvalidToken" || name === "TaskDoesNotExist" ? "This request has already been answered or has expired." : "Something went wrong. Check the Step Functions console."}</p>`, 409);
  }
};
