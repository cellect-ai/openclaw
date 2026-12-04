import { createHash } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { ErrorCodes, errorShape } from "openclaw/plugin-sdk/gateway-runtime";
import { remember } from "./admin-delegation.shared.js";

const authorizationCapability = "fi-operator-turn-authorization";
const operatorEventPrefix = "operator:";

const routeFields = [
  "accountId",
  "workspaceId",
  "channelId",
  "threadTs",
  "sourceTs",
  "requesterSlackUserId",
] as const;
type Route = Record<(typeof routeFields)[number], string>;
type AdmittedTurn = Route & {
  grantId: string;
  actorEmail: string;
  requesterEmail: string;
  agentId: string;
  issuedAt: number;
  expiresAt: number;
  message: string;
  authority: {
    version: 1;
    orgId: string;
    environment: string;
    signature: string;
    messageSha256: string;
  };
};
type SlackOperatorRuntime = {
  preflight: (route: Route) => Promise<Route>;
  enqueue: (turn: AdmittedTurn) => Promise<void>;
};

type OperatorArrival = {
  sessionKey: string;
  eventId?: string;
  accountId?: string;
  senderId?: string;
  channelId?: string;
};
type OperatorArrivalProof = { requesterEmail: string };

export function isSlackOperatorEvent(eventId: string | undefined): boolean {
  return eventId?.startsWith(operatorEventPrefix) === true;
}

export function slackOperatorArrivalProof(api: OpenClawPluginApi, arrival: OperatorArrival) {
  return api.runtime.channel.runtimeContexts
    ?.get?.<{
      proofFor: (arrival: OperatorArrival) => OperatorArrivalProof | undefined;
    }>({ channelId: "slack", capability: authorizationCapability })
    ?.proofFor(arrival);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function requestedRoute(value: unknown): Route {
  const input = record(value);
  const route = Object.fromEntries(routeFields.map((key) => [key, input[key]]));
  if (
    routeFields.some((key) => {
      const field = route[key];
      return typeof field !== "string" || !field.trim() || field.length > 64;
    })
  ) {
    throw new Error("Slack operator turn route is incomplete");
  }
  return route as Route;
}

export function registerSlackOperatorTurn(
  api: OpenClawPluginApi,
  connection: () => { baseUrl: string; token?: string },
) {
  const authorizedArrivals = new Map<
    string,
    OperatorArrival & OperatorArrivalProof & { expiresAt: number }
  >();
  const runtimeFor = (accountId: string) => {
    const runtime = api.runtime.channel.runtimeContexts.get<SlackOperatorRuntime>({
      channelId: "slack",
      accountId,
      capability: "audited-operator-turn",
    });
    if (!runtime) {
      throw new Error("Slack operator turns are unavailable on the selected account");
    }
    return runtime;
  };
  const preflight = async (route: Route, runtime = runtimeFor(route.accountId)) => {
    const verified = await runtime.preflight(route);
    if (routeFields.some((key) => verified[key] !== route[key])) {
      throw new Error("Slack operator turn source verification returned a different route");
    }
    return verified;
  };
  const authorize = async ({ authority, message, ...route }: AdmittedTurn) => {
    const grant = { ...authority, ...route };
    const { baseUrl, token } = connection();
    if (!token) {
      throw new Error("Fi operator turn verification is unavailable");
    }
    const response = await fetch(`${baseUrl}/api/openclaw/slack-operator-turn/consume`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ grant, message }),
    });
    if (response.status === 403) {
      return false;
    }
    if (!response.ok) {
      throw new Error("Fi operator turn verification is unavailable");
    }
    const receipt = record(await response.json());
    const grantFields = [
      "grantId",
      "orgId",
      "environment",
      "actorEmail",
      "requesterEmail",
      "agentId",
    ] as const;
    return (
      receipt.allowed === true &&
      [...grantFields, ...routeFields].every((key) => receipt[key] === grant[key])
    );
  };
  api.runtime.channel.runtimeContexts.register({
    channelId: "slack",
    capability: authorizationCapability,
    context: {
      authorizeDispatch: async (turn: AdmittedTurn, sessionKey: string) => {
        const route =
          /^agent:([^:]+):slack:(?:channel|group):([cg][a-z0-9]+):thread:(\d+\.\d+)$/.exec(
            sessionKey.toLowerCase(),
          );
        if (
          !route ||
          route[1] !== turn.agentId ||
          route[2] !== turn.channelId.toLowerCase() ||
          route[3] !== turn.threadTs ||
          Date.now() >= turn.expiresAt ||
          !(await authorize(turn))
        ) {
          return false;
        }
        const eventId = `${operatorEventPrefix}${turn.grantId}`;
        remember(authorizedArrivals, eventId, {
          sessionKey: sessionKey.toLowerCase(),
          accountId: turn.accountId,
          senderId: turn.requesterSlackUserId,
          channelId: turn.channelId,
          requesterEmail: turn.requesterEmail,
          expiresAt: turn.expiresAt,
        });
        return true;
      },
      proofFor: (arrival: OperatorArrival): OperatorArrivalProof | undefined => {
        if (!arrival.eventId) {
          return undefined;
        }
        const proof = authorizedArrivals.get(arrival.eventId);
        return proof &&
          Date.now() < proof.expiresAt &&
          proof.sessionKey === arrival.sessionKey &&
          proof.accountId === arrival.accountId &&
          proof.senderId === arrival.senderId &&
          proof.channelId === arrival.channelId
          ? { requesterEmail: proof.requesterEmail }
          : undefined;
      },
    },
  });

  api.registerGatewayMethod(
    "slack.operatorTurn.preflight",
    async ({ params, respond }) => {
      try {
        respond(true, await preflight(requestedRoute(params)));
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Slack operator turn verification failed";
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, message));
      }
    },
    { scope: "operator.admin" },
  );

  api.registerGatewayMethod(
    "slack.operatorTurn.start",
    async ({ params, respond }) => {
      try {
        const grant = record(params?.grant);
        const message = params?.message;
        const { grantId, actorEmail, requesterEmail, agentId, issuedAt, expiresAt } = grant;
        const { orgId, environment, signature, messageSha256 } = grant;
        if (
          grant.version !== 1 ||
          typeof grantId !== "string" ||
          !/^[a-f0-9-]{36}$/i.test(grantId) ||
          typeof orgId !== "string" ||
          typeof environment !== "string" ||
          typeof signature !== "string" ||
          typeof messageSha256 !== "string" ||
          typeof actorEmail !== "string" ||
          typeof requesterEmail !== "string" ||
          typeof agentId !== "string" ||
          typeof issuedAt !== "number" ||
          !Number.isSafeInteger(issuedAt) ||
          typeof expiresAt !== "number" ||
          !Number.isSafeInteger(expiresAt) ||
          expiresAt <= Date.now() ||
          typeof message !== "string" ||
          !message.trim() ||
          message.length > 8000 ||
          grant.messageSha256 !== createHash("sha256").update(message).digest("hex")
        ) {
          throw new Error("Slack operator turn grant or message is invalid");
        }

        const target = requestedRoute(grant);
        const runtime = runtimeFor(target.accountId);
        await preflight(target, runtime);
        const turn: AdmittedTurn = {
          ...target,
          grantId,
          actorEmail,
          requesterEmail,
          agentId,
          issuedAt,
          expiresAt,
          message,
          authority: { version: 1, orgId, environment, signature, messageSha256 },
        };
        if (!(await authorize(turn))) {
          throw new Error("Fi refused the Slack operator turn grant");
        }
        // An RPC retry recovers the same native ingress row by its signed grant ID.
        await runtime.enqueue(turn);
        respond(true, { grantId, status: "accepted" });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Slack operator turn could not be started";
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, message));
      }
    },
    { scope: "operator.admin" },
  );
}
