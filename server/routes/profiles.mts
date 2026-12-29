// Local user-profiles management (Labs) + secondary gateway lifecycle:
//   GET    /api/profile-connections
//   GET    /api/profiles
//   POST   /api/profiles
//   POST   /api/profiles/:id/restart
//   PATCH  /api/profiles/:id
//   DELETE /api/profiles/:id
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  addLocalProfile,
  editProfile,
  isLocalProfileRequest,
  profileConnections,
  profileDirectory,
  readProfiles,
  removeProfile,
  renewProfileToken,
  startProfileGateways,
} from "../profiles.mts";
import { findT3Binary, terminateProvisioningChildren } from "../profile-t3-manager.mts";
import { sameOriginRequest } from "../request-origin.mts";
import type { SendFn } from "./router.mts";

const PROFILE_ROUTE_RE = /^\/api\/profiles(?:\/([a-z][a-z0-9-]{0,31})(?:\/(restart))?)?$/;

export function createProfileRoutes({
  profileId,
  secondaryProfile,
  profileEnvironmentId,
  profileRoot,
  profileRootPort,
  dataRoot,
  port,
  t3Url,
  t3SecretsDir,
  staticDir,
  getLocalToken,
  getTailnetPort,
  profilesOn,
  profilesEnabled,
  allowedOrigins,
  send,
  readBody,
  requireJson,
}: {
  profileId: string;
  secondaryProfile: boolean;
  profileEnvironmentId?: string;
  profileRoot: string;
  profileRootPort: number;
  dataRoot: string;
  port: number;
  t3Url: string;
  t3SecretsDir: string;
  staticDir: string;
  getLocalToken: () => string;
  getTailnetPort: () => number;
  profilesOn: () => Promise<boolean>;
  profilesEnabled: () => Promise<boolean>;
  allowedOrigins: Set<string>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const readProfileList = () => readProfiles(profileRoot, profileRootPort);

  let managedProfiles: ReturnType<typeof startProfileGateways> | null = null;
  let profileSync: Promise<void> = Promise.resolve();

  async function syncProfileGatewaysNow() {
    if (secondaryProfile) return;
    let profiles: ReturnType<typeof readProfileList> = [];
    if (await profilesEnabled()) {
      try {
        profiles = readProfileList();
      } catch (error) {
        console.error("Could not read Threebot profiles:", error);
      }
    } else if (!managedProfiles) {
      return;
    }
    if (managedProfiles) {
      managedProfiles.sync(profiles);
    } else {
      managedProfiles = startProfileGateways({
        home: dataRoot,
        profiles,
        primaryPort: port,
        primaryT3Url: t3Url,
        primaryT3SecretsDir: t3SecretsDir,
        staticDir,
      });
    }
  }

  /** One at a time, so a quick off and on can't start a profile twice; the manager waits for stopped ones to exit. */
  function syncProfileGateways() {
    profileSync = profileSync.then(syncProfileGatewaysNow, syncProfileGatewaysNow);
    return profileSync;
  }

  function stop() {
    terminateProvisioningChildren();
    managedProfiles?.stop();
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    const profileRoute = PROFILE_ROUTE_RE.exec(p);
    if (!profileRoute && p !== "/api/profile-connections") return false;

    // Settings → Labs → User profiles: while it's off, the default profile has no profiles at all.
    if (!(await profilesOn())) {
      if (p === "/api/profiles" && req.method === "GET") {
        send(res, 200, null, { "cache-control": "no-store" });
        return true;
      }
      send(res, 404, { error: "not found" });
      return true;
    }

    if (p === "/api/profile-connections") {
      if (req.method !== "GET") return false;
      if (!isLocalProfileRequest(req, profileId, port)) {
        send(res, 403, { error: "Check connections on the host device" });
        return true;
      }
      const connections = await profileConnections({
        home: profileRoot,
        primaryPort: profileRootPort,
        current: profileId,
        t3Url,
        token: getLocalToken(),
        ...(profileEnvironmentId ? { currentEnvironmentId: profileEnvironmentId } : {}),
        gatewayStatus: managedProfiles?.status(),
      });
      send(res, 200, { connections }, { "cache-control": "no-store" });
      return true;
    }

    const id = profileRoute![1];
    const subAction = profileRoute![2];
    const local = isLocalProfileRequest(req, profileId, port);
    const directory = () => profileDirectory(readProfileList(), profileRootPort, profileId, profileRoot, {
      includeConnectionDetails: !secondaryProfile && local,
      managedT3Available: !secondaryProfile && local ? Boolean(findT3Binary()) : undefined,
    });
    if (!id && req.method === "GET") {
      send(res, 200, local ? directory() : null, { "cache-control": "no-store" });
      return true;
    }
    if (!local || secondaryProfile || !sameOriginRequest(req, { allowed: allowedOrigins })) {
      send(res, 403, { error: "Manage profiles from the default profile on this device" });
      return true;
    }
    const localToken = getLocalToken();
    const tailnetPort = getTailnetPort();
    try {
      if (!id && req.method === "POST") {
        requireJson(req);
        const { name, color, avatar, managedT3, t3Url: newT3Url, token: newToken, t3SecretsDir: newSecretsDir } = await readBody(req, 8192);
        const created = await addLocalProfile({
          home: profileRoot,
          primaryPort: port,
          primaryT3Url: t3Url,
          primaryT3SecretsDir: t3SecretsDir,
          primaryToken: localToken,
          reservedPorts: tailnetPort ? [tailnetPort] : [],
          name,
          color,
          avatar,
          managedT3,
          t3Url: newT3Url,
          token: newToken,
          t3SecretsDir: newSecretsDir,
        });
        await syncProfileGateways();
        send(res, 201, { ...directory(), created: created.id }, { "cache-control": "no-store" });
        return true;
      }
      if (id && subAction === "restart" && req.method === "POST") {
        const target = readProfileList().find((profile) => profile.id === id && !profile.archived);
        if (!target) {
          send(res, 404, { error: "Active additional profile not found" });
          return true;
        }
        await syncProfileGateways();
        managedProfiles?.restart(id);
        send(res, 200, directory(), { "cache-control": "no-store" });
        return true;
      }
      if (id && !subAction && req.method === "PATCH") {
        requireJson(req);
        const { name, color, avatar, archived, t3Token, port: newPort, t3Url: newT3Url, t3SecretsDir: newSecretsDir } = await readBody(req, 8192);
        const isStandaloneTokenRenewal = t3Token !== undefined
          && [name, color, avatar, archived, newPort, newT3Url, newSecretsDir].every((value) => value === undefined);
        if (isStandaloneTokenRenewal) {
          await renewProfileToken(profileRoot, port, id, t3Token, localToken);
          managedProfiles?.reload(id);
          send(res, 200, directory(), { "cache-control": "no-store" });
          return true;
        }
        if (archived !== undefined && typeof archived !== "boolean") {
          send(res, 400, { error: "Invalid archive state" });
          return true;
        }
        await editProfile(profileRoot, port, id, {
          name,
          color,
          avatar,
          archived,
          port: newPort,
          t3Url: newT3Url,
          t3SecretsDir: newSecretsDir,
          t3Token,
        }, {
          primaryT3Url: t3Url,
          primaryT3SecretsDir: t3SecretsDir,
          primaryToken: localToken,
          reservedPorts: tailnetPort ? [tailnetPort] : [],
        });
        await syncProfileGateways();
        if (t3Token !== undefined) managedProfiles?.reload(id);
        send(res, 200, directory(), { "cache-control": "no-store" });
        return true;
      }
      if (id && !subAction && req.method === "DELETE") {
        // Only an archived profile can go, and its gateway is already stopping; never stop a running one here.
        if (!readProfileList().some((profile) => profile.id === id && profile.archived)) {
          send(res, 400, { error: "Archive this profile before deleting it" });
          return true;
        }
        await managedProfiles?.stopAndWait(id);
        try {
          await removeProfile(profileRoot, port, id);
        } finally {
          await syncProfileGateways();
        }
        send(res, 200, directory(), { "cache-control": "no-store" });
        return true;
      }
      send(res, 405, { error: "Method not allowed" });
      return true;
    } catch (error) {
      send(res, 400, { error: error instanceof Error ? error.message : "Couldn't update profiles" });
      return true;
    }
  }

  return {
    handle,
    syncProfileGateways,
    stop,
  };
}
