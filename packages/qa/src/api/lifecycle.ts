import type { HttpCheck, HttpStep, QaCase, QaStep } from "../spec.js";
import { generateValid, mutations, UNIQ } from "./data.js";
import {
  buildParts,
  type DeriveOptions,
  makeCase,
  rejectionStatus,
  requestOf,
  slug,
  statusOf,
  type Uncovered,
} from "./derive.js";
import type { ApiOperation, ApiSpec, JsonSchema } from "./openapi.js";

/**
 * A resource the API creates and manages: `POST /items` makes one, `/items/{id}`
 * reads, changes and removes it. Found from the shape of the paths, because that
 * is what REST APIs share whatever language they are written in.
 */
export type Chain = {
  /** `items`, from the collection path. */
  resource: string;
  create: ApiOperation;
  list?: ApiOperation;
  get?: ApiOperation;
  update?: ApiOperation;
  remove?: ApiOperation;
  idParam: string;
  /** Where the id is in the create response. */
  idPath: string;
  /** Where the array is in the list response: `$` for a bare array. */
  listPath?: string;
};

export type Inferred = {
  chains: Chain[];
  /** Operations that look like a resource but cannot be followed, and why. */
  blocked: { operation: ApiOperation; reason: string }[];
};

const ITEM = /^(.*)\/\{([^}/]+)\}$/;
const DONE = [200, 202, 204, 404, 410];

/** Find every create-and-manage resource in the spec. */
export function inferChains(spec: ApiSpec): Inferred {
  const live = spec.operations.filter((op) => op.hints.skip === undefined);
  const chains: Chain[] = [];
  const blocked: Inferred["blocked"] = [];

  for (const create of live.filter((op) => op.method === "POST" && !op.path.includes("{"))) {
    const members = live.filter((op) => {
      const match = ITEM.exec(op.path);
      return match?.[1] === create.path && !(match[1] ?? "").includes("{");
    });
    if (members.length === 0) continue;

    const param = ITEM.exec(members[0]?.path ?? "")?.[2] as string;
    const usable = (op: ApiOperation): boolean =>
      ITEM.exec(op.path)?.[2] === param &&
      // A required query or header the case cannot fill makes the request unrepresentable here.
      op.params.every((item) => item.in === "path" || !item.required);

    const idPath = idPathOf(create, param);
    if (idPath === undefined) {
      for (const op of [create, ...members]) {
        blocked.push({
          operation: op,
          reason:
            "the create response documents no id property, so the new resource cannot be followed",
        });
      }
      continue;
    }

    const listOp = live.find(
      (op) =>
        op.method === "GET" &&
        op.path === create.path &&
        op.params.every((item) => item.required === false),
    );

    chains.push({
      resource: slug(create.path.replace(/^\//, "").replace(/\//g, "-")),
      create,
      ...(listOp !== undefined && listPathOf(listOp) !== undefined
        ? { list: listOp, listPath: listPathOf(listOp) as string }
        : {}),
      ...optional(
        "get",
        members.find((op) => op.method === "GET" && usable(op)),
      ),
      ...optional(
        "update",
        members.find((op) => op.method === "PUT" && usable(op)) ??
          members.find((op) => op.method === "PATCH" && usable(op)),
      ),
      ...optional(
        "remove",
        members.find((op) => op.method === "DELETE" && usable(op)),
      ),
      idParam: param,
      idPath,
    });
  }

  return { chains, blocked };
}

function optional<K extends string>(
  key: K,
  op: ApiOperation | undefined,
): { [P in K]?: ApiOperation } {
  return op === undefined ? {} : ({ [key]: op } as { [P in K]?: ApiOperation });
}

function successSchema(op: ApiOperation): JsonSchema | undefined {
  return op.responses.find(
    (response) => /^2/.test(response.status) && response.schema !== undefined,
  )?.schema;
}

function idPathOf(create: ApiOperation, param: string): string | undefined {
  const properties = successSchema(create)?.properties;
  if (properties === null || typeof properties !== "object") return undefined;
  return [param, "id"].find((name) => Object.hasOwn(properties, name));
}

function listPathOf(list: ApiOperation): string | undefined {
  const schema = successSchema(list);
  if (schema?.type === "array") return "$";
  const properties = schema?.properties;
  if (properties === null || typeof properties !== "object") return undefined;
  return Object.entries(properties as Record<string, JsonSchema>).find(
    ([, value]) => value.type === "array",
  )?.[0];
}

export type Stateful = {
  cases: QaCase[];
  uncovered: Uncovered[];
  /** Operation ids and the checks these cases stand in for, to clear their gaps. */
  covers: { operation: string; check: string }[];
  chains: Chain[];
};

/**
 * The checks that need a real resource: create, read, update, delete and read
 * again; the list agreeing with all that; repeated requests; and another
 * account being refused. Every case cleans up after itself when the API lets it.
 */
export function deriveStateful(spec: ApiSpec, options: DeriveOptions): Stateful {
  const { chains, blocked } = inferChains(spec);
  const cases: QaCase[] = [];
  const uncovered: Uncovered[] = [];
  const covers: Stateful["covers"] = [];

  for (const item of blocked) {
    uncovered.push({
      operation: item.operation.id,
      method: item.operation.method,
      path: item.operation.path,
      check: "lifecycle",
      reason: item.reason,
    });
  }

  for (const chain of chains) {
    const miss = (check: string, reason: string): void => {
      uncovered.push({
        operation: chain.create.id,
        method: chain.create.method,
        path: chain.create.path,
        check,
        reason,
      });
    };

    const made = deriveChain(chain, options, miss);
    cases.push(...made.cases);

    if (made.cases.length > 0) {
      for (const op of [chain.create, chain.get, chain.update, chain.remove, chain.list]) {
        if (op !== undefined) covers.push({ operation: op.id, check: "happy" });
      }
    }
    if (made.cases.some((item) => item.id.includes("/invalid/")) && chain.update !== undefined) {
      covers.push({ operation: chain.update.id, check: "invalid" });
    }
  }

  return { cases, uncovered, covers, chains };
}

type Context = {
  chain: Chain;
  options: DeriveOptions;
  /** A valid create request. */
  createParts: ReturnType<typeof buildParts> & { ok: true };
};

function deriveChain(
  chain: Chain,
  options: DeriveOptions,
  miss: (check: string, reason: string) => void,
): { cases: QaCase[] } {
  const built = buildParts(chain.create, { seededOnly: true });
  if (!built.ok) {
    miss("lifecycle", `cannot build the create request: ${built.reason}`);
    return { cases: [] };
  }

  const context: Context = { chain, options, createParts: built };
  const cases: QaCase[] = [];
  const { get, update, remove, list } = chain;

  if (get !== undefined || update !== undefined || remove !== undefined) {
    cases.push(lifecycleCase(context));
  } else {
    miss("lifecycle", "the resource has no read, update or delete operation to follow the create");
  }

  if (list !== undefined) cases.push(listCase(context));

  if (remove !== undefined) cases.push(idempotentDelete(context));
  if (update?.method === "PUT") {
    const put = idempotentPut(context);
    if (put !== undefined) cases.push(put);
  }

  if (hasIdempotencyKey(chain.create)) cases.push(keyReplay(context));
  else
    miss(
      "idempotency",
      "the create operation declares no Idempotency-Key header, so there is no replay to check",
    );

  if (options.profiles === undefined) {
    miss(
      "authz",
      "needs two accounts: pass --profiles A,B naming two environment profiles, then regenerate",
    );
  } else if (get === undefined && update === undefined && remove === undefined) {
    miss("authz", "there is no read, update or delete to try as the other account");
  } else {
    cases.push(authzCase(context, options.profiles));
  }

  if (update?.body !== undefined && !update.body.form) cases.push(...invalidUpdates(context));

  return { cases };
}

// ---- steps -----------------------------------------------------------------

const idRef = "${save.id}";

function itemPath(op: ApiOperation, chain: Chain): string {
  return op.path.replace(`{${chain.idParam}}`, idRef);
}

function createStep(
  context: Context,
  extra: { key?: string; as?: string; save?: Record<string, string>; expectSame?: boolean } = {},
): HttpStep {
  const { chain, createParts } = context;
  const request = requestOf(chain.create, createParts.parts);
  const checks: HttpCheck[] = [{ status: statusOf(successOf(chain.create)) }];
  if (extra.expectSame === true) {
    checks.push({ json: { path: chain.idPath, equals: idRef } });
  }

  return {
    request: { ...request, ...(extra.as !== undefined ? { auth: extra.as } : {}) },
    expect: checks,
    save: extra.save ?? { id: chain.idPath },
    ...(extra.key !== undefined ? { idempotency_key: extra.key } : {}),
  };
}

function successOf(op: ApiOperation) {
  return op.responses.filter((response) => /^2/.test(response.status));
}

function getStep(context: Context, as?: string, echo = true): HttpStep {
  const { chain } = context;
  const op = chain.get as ApiOperation;
  const checks: HttpCheck[] = [{ status: statusOf(successOf(op)) }];
  if (echo) checks.push(...echoChecks(context, op, context.createParts.parts.body));

  return {
    request: {
      method: "GET",
      path: itemPath(op, chain),
      ...(as !== undefined ? { auth: as } : {}),
    },
    expect: checks,
  };
}

/** The read response repeats what was written: the id, and each plain field both schemas share. */
function echoChecks(context: Context, read: ApiOperation, written: unknown): HttpCheck[] {
  const checks: HttpCheck[] = [];
  const properties = successSchema(read)?.properties as Record<string, JsonSchema> | undefined;
  if (properties === undefined) return checks;

  if (Object.hasOwn(properties, context.chain.idPath)) {
    checks.push({ json: { path: context.chain.idPath, equals: idRef } });
  }

  if (written !== null && typeof written === "object" && !Array.isArray(written)) {
    for (const [name, value] of Object.entries(written as Record<string, unknown>)) {
      if (checks.length >= 6) break;
      if (!Object.hasOwn(properties, name)) continue;
      if (!["string", "number", "boolean"].includes(typeof value)) continue;
      checks.push({ json: { path: name, equals: value } });
    }
  }
  return checks;
}

function deleteStep(
  context: Context,
  as?: string,
  accept: number[] | undefined = undefined,
): HttpStep {
  const op = context.chain.remove as ApiOperation;
  return {
    request: {
      method: "DELETE",
      path: itemPath(op, context.chain),
      ...(as !== undefined ? { auth: as } : {}),
    },
    expect: [{ status: accept ?? statusOf(successOf(op)) }],
  };
}

/** The new values for an update: different from the create's, so a change is visible. */
function updateBody(context: Context): unknown {
  const op = context.chain.update as ApiOperation;
  if (op.body === undefined || op.body.form) return undefined;
  const hinted = op.hints.request?.body;
  const generated =
    hinted !== undefined
      ? { ok: true as const, value: hinted }
      : generateValid(op.body.schema, { preferExamples: false });
  return generated.ok ? swapUniq(generated.value, "${uniq.upd}") : undefined;
}

function updateStep(context: Context, body: unknown, as?: string, accept?: number[]): HttpStep {
  const { chain } = context;
  const op = chain.update as ApiOperation;
  return {
    request: {
      method: op.method,
      path: itemPath(op, chain),
      ...(body !== undefined ? { body } : {}),
      ...(as !== undefined ? { auth: as } : {}),
    },
    expect: [{ status: accept ?? statusOf(successOf(op)) }],
  };
}

/** Remove the resource after the case, whether it passed or failed. A missing one is fine. */
function teardownOf(context: Context): QaStep[] | undefined {
  return context.chain.remove === undefined ? undefined : [deleteStep(context, undefined, DONE)];
}

function swapUniq(value: unknown, token: string): unknown {
  if (typeof value === "string") return value.split(UNIQ).join(token);
  if (Array.isArray(value)) return value.map((item) => swapUniq(item, token));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        swapUniq(item, token),
      ]),
    );
  }
  return value;
}

// ---- cases -----------------------------------------------------------------

function chainCase(
  context: Context,
  input: {
    suffix: string;
    check: "lifecycle" | "idempotency" | "authz" | "invalid";
    title: string;
    ops: (ApiOperation | undefined)[];
    steps: HttpStep[];
    setup?: HttpStep[];
    expect?: HttpCheck[];
    notes?: string;
    extraTags?: string[];
  },
): QaCase {
  const { chain, options } = context;
  const ops = input.ops.filter((op): op is ApiOperation => op !== undefined);
  const teardown = teardownOf(context);
  const base = makeCase(chain.create, options, {
    check: "happy",
    suffix: input.suffix,
    title: input.title,
    steps: input.steps,
    expect: input.expect ?? [],
    tags: [],
    notes: input.notes,
  });

  return {
    ...base,
    id: `api/${chain.resource}/${input.suffix}`,
    effect: "write",
    tags: [
      "api",
      `api:${input.check}`,
      ...new Set(ops.map((op) => `op:${op.id}`)),
      ...(teardown === undefined ? ["no-cleanup"] : []),
      ...(input.extraTags ?? []),
    ],
    routes: [...new Set(ops.map((op) => `${op.method} ${op.path}`))],
    setup: input.setup ?? [],
    ...(teardown !== undefined ? { teardown } : {}),
    ...(teardown === undefined
      ? {
          notes:
            `${input.notes ?? ""} The API has no delete for this resource, so each run leaves one behind.`.trim(),
        }
      : {}),
  };
}

function lifecycleCase(context: Context): QaCase {
  const { chain } = context;
  const steps: HttpStep[] = [createStep(context)];
  const body = chain.update !== undefined ? updateBody(context) : undefined;

  if (chain.get !== undefined) steps.push(getStep(context));
  if (chain.update !== undefined) {
    steps.push(updateStep(context, body));
    if (chain.get !== undefined) {
      steps.push({
        ...getStep(context, undefined, false),
        expect: [
          { status: statusOf(successOf(chain.get)) },
          ...echoChecks(context, chain.get, body),
        ],
      });
    }
  }
  if (chain.remove !== undefined) {
    steps.push(deleteStep(context));
    if (chain.get !== undefined) {
      steps.push({ ...getStep(context, undefined, false), expect: [{ status: [404, 410] }] });
    }
  }

  return chainCase(context, {
    suffix: "lifecycle",
    check: "lifecycle",
    title: `${chain.resource}: create, read, update, delete, and the resource is gone`,
    ops: [chain.create, chain.get, chain.update, chain.remove],
    steps,
  });
}

function listCase(context: Context): QaCase {
  const { chain } = context;
  const list = chain.list as ApiOperation;
  const listRequest = (): HttpStep["request"] => ({ method: "GET", path: list.path });
  const element = { path: chain.idPath, equals: idRef };

  const steps: HttpStep[] = [
    createStep(context),
    {
      request: listRequest(),
      expect: [
        { status: statusOf(successOf(list)) },
        { json: { path: chain.listPath as string, any: element } },
      ],
    },
  ];

  if (chain.remove !== undefined) {
    steps.push(deleteStep(context), {
      request: listRequest(),
      expect: [
        { status: statusOf(successOf(list)) },
        { json: { path: chain.listPath as string, none: element } },
      ],
    });
  }

  return chainCase(context, {
    suffix: "list",
    check: "lifecycle",
    title: `${chain.resource}: the list shows a new resource and stops showing a deleted one`,
    ops: [chain.create, list, chain.remove],
    steps,
    notes:
      "Assumes the new resource appears in the list's first page. If the list is paginated or filtered, narrow it with x-portolan-qa or edit this case.",
  });
}

function idempotentDelete(context: Context): QaCase {
  const { chain } = context;
  return chainCase(context, {
    suffix: "idempotency/delete",
    check: "idempotency",
    title: `${chain.resource}: deleting twice does not fail`,
    ops: [chain.create, chain.remove],
    steps: [createStep(context), deleteStep(context), deleteStep(context, undefined, DONE)],
  });
}

function idempotentPut(context: Context): QaCase | undefined {
  const { chain } = context;
  const body = updateBody(context);
  if (body === undefined) return undefined;

  const steps = [createStep(context), updateStep(context, body), updateStep(context, body)];
  if (chain.get !== undefined) {
    steps.push({
      ...getStep(context, undefined, false),
      expect: [{ status: statusOf(successOf(chain.get)) }, ...echoChecks(context, chain.get, body)],
    });
  }

  return chainCase(context, {
    suffix: "idempotency/put",
    check: "idempotency",
    title: `${chain.resource}: sending the same update twice gives the same result`,
    ops: [chain.create, chain.update, chain.get],
    steps,
  });
}

function hasIdempotencyKey(op: ApiOperation): boolean {
  return op.params.some(
    (param) => param.in === "header" && param.name.toLowerCase() === "idempotency-key",
  );
}

function keyReplay(context: Context): QaCase {
  const { chain } = context;
  const key = "qa-${uniq}";
  const first = createStep(context, { key });
  const second = createStep(context, { key, save: { id2: chain.idPath }, expectSame: true });

  const base = chainCase(context, {
    suffix: "idempotency/key-replay",
    check: "idempotency",
    title: `${chain.resource}: the same Idempotency-Key creates one resource, not two`,
    ops: [chain.create, chain.remove],
    steps: [first, second],
  });

  // A server that ignores the key makes a second resource: clean that up too.
  return chain.remove === undefined
    ? base
    : {
        ...base,
        teardown: [
          deleteStep(context, undefined, DONE),
          {
            ...deleteStep(context, undefined, DONE),
            request: {
              method: "DELETE",
              path: itemPath(chain.remove, chain).replace(idRef, "${save.id2}"),
            },
          },
        ],
      };
}

function authzCase(context: Context, profiles: [string, string]): QaCase {
  const { chain } = context;
  const [owner, other] = profiles;
  const refused = [403, 404];
  const steps: HttpStep[] = [createStep(context, { as: owner })];

  if (chain.get !== undefined) {
    steps.push({ ...getStep(context, other, false), expect: [{ status: refused }] });
  }
  if (chain.update !== undefined) {
    steps.push(updateStep(context, updateBody(context), other, refused));
  }
  if (chain.remove !== undefined) steps.push(deleteStep(context, other, refused));
  // The owner's resource must still be there, and unchanged.
  if (chain.get !== undefined) steps.push(getStep(context, owner));

  return chainCase(context, {
    suffix: "authz",
    check: "authz",
    title: `${chain.resource}: ${other} cannot read, change or delete what ${owner} created`,
    ops: [chain.create, chain.get, chain.update, chain.remove],
    steps,
    notes: `Needs environment profiles "${owner}" and "${other}", each with credentials. Cleanup runs as the environment's default account, so make that ${owner}.`,
  });
}

function invalidUpdates(context: Context): QaCase[] {
  const { chain, options } = context;
  const update = chain.update as ApiOperation;
  const base = updateBody(context);
  if (base === undefined || update.body === undefined) return [];

  return mutations(update.body.schema, base, { recurse: true, limit: options.maxInvalid }).map(
    (item) =>
      chainCase(context, {
        suffix: `invalid/${slug(update.id)}/${slug(item.name)}`,
        check: "invalid",
        title: `${update.method} ${update.path}: rejects invalid input (${item.reason})`,
        ops: [update],
        setup: [createStep(context)],
        steps: [
          {
            request: {
              method: update.method,
              path: itemPath(update, chain),
              body: item.value,
            },
            expect: [{ status: rejectionStatus(update) }],
          },
        ],
      }),
  );
}
