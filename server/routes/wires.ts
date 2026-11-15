// Wires of one environment: list, add, remove, move one to a position, put a cache pin on one or take it off,
// and the list into one target (read it, or put it in a new order). Every change publishes wires.changed.
import type { Router } from "../router.ts";
import { HttpError, withStatus } from "../router.ts";
import type { Wire, NewWire } from "../../core/storage/types.ts";
import type { CachePin } from "../../providers/types.ts";
import { bodyObject } from "./storage-routes.ts";
import type { StorageRouteDeps } from "./storage-routes.ts";

export function registerWireRoutes(router: Router, { store, publish }: StorageRouteDeps): void {
  const changed = (environment: string, target: string, wires: string[], deleted?: true) =>
    publish({ type: "wires.changed", environment, target, wires, ...(deleted ? { deleted } : {}) });

  // The wire, checked to belong to this environment (storage finds a wire by its id alone).
  async function wireIn(environmentId: string, wireId: string): Promise<Wire> {
    const wire = (await store.listWires(environmentId)).find((item) => item.id === wireId);
    if (!wire) throw new HttpError(404, `There is no wire with id ${wireId} in this environment.`);
    return wire;
  }

  router.add("GET", "/environments/:id/wires", async ({ params }) => ({ wires: await store.listWires(params.id!) }));

  router.add("POST", "/environments/:id/wires", async ({ params, body }) => {
    const input = bodyObject(body);
    // Storage checks from, to, delivers and position and refuses anything wrong with a plain message.
    const wire = await store.addWire(params.id!, {
      from: input.from,
      to: input.to,
      delivers: input.delivers,
      ...(input.position === undefined ? {} : { position: input.position }),
      ...(input.pin === undefined || input.pin === null ? {} : { pin: input.pin }),
    } as NewWire);
    changed(params.id!, wire.to, [wire.id]);
    return withStatus(201, { wire });
  });

  router.add("DELETE", "/environments/:id/wires/:wireId", async ({ params }) => {
    const wire = await wireIn(params.id!, params.wireId!);
    await store.removeWire(wire.id);
    changed(params.id!, wire.to, [wire.id], true);
    return { ok: true };
  });

  router.add("PUT", "/environments/:id/wires/:wireId/position", async ({ params, body }) => {
    const wire = await wireIn(params.id!, params.wireId!);
    const wires = await store.moveWire(wire.id, bodyObject(body).position as number);
    changed(params.id!, wire.to, [wire.id]);
    return { wires };
  });

  // A cache pin on the wire: "5m" or "1h" (it goes on the last piece the wire delivers), null to take it off.
  router.add("PUT", "/environments/:id/wires/:wireId/pin", async ({ params, body }) => {
    const wire = await wireIn(params.id!, params.wireId!);
    const input = bodyObject(body);
    if (!("pin" in input)) throw new HttpError(400, 'The body needs "pin": "5m", "1h", or null to take the pin off');
    const changedWire = await store.setWirePin(wire.id, input.pin as CachePin | null);
    changed(params.id!, wire.to, [wire.id]);
    return { wire: changedWire };
  });

  router.add("DELETE", "/environments/:id/wires/:wireId/pin", async ({ params }) => {
    const wire = await wireIn(params.id!, params.wireId!);
    const changedWire = await store.setWirePin(wire.id, null);
    changed(params.id!, wire.to, [wire.id]);
    return { wire: changedWire };
  });

  router.add("GET", "/environments/:id/wires-into/:moduleId", async ({ params }) => ({
    wires: await store.listWiresTo(params.id!, params.moduleId!),
  }));

  router.add("PUT", "/environments/:id/wires-into/:moduleId", async ({ params, body }) => {
    const order = bodyObject(body).wires;
    if (!Array.isArray(order) || !order.every((id) => typeof id === "string")) {
      throw new HttpError(400, 'The body needs "wires": the wire ids into this module, in their new order');
    }
    const wires = await store.reorderWires(params.id!, params.moduleId!, order);
    changed(params.id!, params.moduleId!, wires.map((wire) => wire.id));
    return { wires };
  });
}
