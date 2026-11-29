import {
  CommandeStatut,
  NotificationType,
  Prisma,
  PrismaClient,
  UserRole,
} from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";

import { getOrderSelect } from "@/lib/helpers/orders";
import {
  canTransition,
  roleCanTransition,
  STATUS_LABELS_EN,
} from "@/lib/orders/workflow";

export type OrderErrorCode =
  | "PRODUCT_NOT_FOUND"
  | "INSUFFICIENT_STOCK"
  | "ORDER_NOT_FOUND"
  | "INVALID_TRANSITION"
  | "INVALID_DRIVER"
  | "NOT_ASSIGNABLE"
  | "INVALID_LOCATION"
  | "TRACKING_INACTIVE"
  | "TOO_FREQUENT"
  | "FORBIDDEN";

/**
 * Prisma's default interactive-transaction limit is 5 s, which a slow or remote
 * database can exceed under load (the transaction would then fail half-way and
 * roll back). Wait up to 10 s to start and allow 30 s to finish.
 */
export const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

const shortRef = (id: string) => id.slice(-8);

/**
 * Tell every administrator something about an order. The shop owner sees all orders, whoever placed them, so
 * every administrator account is notified (a shop normally has one).
 */
export async function notifyAdmins(
  tx: Prisma.TransactionClient,
  note: { type: NotificationType; objet: string; text: string; url: string }
) {
  const admins = await tx.user.findMany({ where: { role: UserRole.ADMIN }, select: { id: true } });
  if (admins.length === 0) return;
  await tx.notification.createMany({
    data: admins.map((a) => ({ userId: a.id, type: note.type, objet: note.objet, text: note.text, urlRedirection: note.url })),
  });
}

export class OrderError extends Error {
  constructor(
    public code: OrderErrorCode,
    message: string
  ) {
    super(message);
    this.name = "OrderError";
  }
}

export interface CreateOrderInput {
  userId: string;
  addresse: { rue: string; ville: string; wilaya: string; codePostal: string; repere?: string; latitude?: number; longitude?: number };
  produits: Array<{
    produitId: string;
    quantite: number;
    couleurId?: string;
    tailleId?: string;
  }>;
}

/**
 * Create an order atomically: stock check + decrement, address, order lines,
 * payment record and the first status-history entry all succeed or none do.
 * Prices always come from the database, never from the caller.
 */
export async function createOrder(db: PrismaClient, input: CreateOrderInput) {
  const { userId, addresse, produits } = input;

  return db.$transaction(async (tx) => {
    // Several lines may reference the same product: check stock on the sum.
    const wanted = new Map<string, number>();
    for (const line of produits) {
      wanted.set(line.produitId, (wanted.get(line.produitId) ?? 0) + line.quantite);
    }

    const products = await tx.produit.findMany({
      where: { id: { in: [...wanted.keys()] } },
      select: {
        id: true,
        nom: true,
        prix: true,
        images: { select: { imagePublicId: true }, take: 1 },
      },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    for (const id of wanted.keys()) {
      if (!byId.has(id)) {
        throw new OrderError("PRODUCT_NOT_FOUND", `Product ${id} not found.`);
      }
    }

    // Conditional decrement: succeeds only if enough stock remains, so two
    // concurrent orders can never drive stock below zero.
    for (const [id, qty] of wanted) {
      const res = await tx.produit.updateMany({
        where: { id, qteStock: { gte: qty } },
        data: { qteStock: { decrement: qty } },
      });
      if (res.count === 0) {
        throw new OrderError(
          "INSUFFICIENT_STOCK",
          `Not enough stock for “${byId.get(id)!.nom}”.`
        );
      }
    }

    let total = new Decimal(0);
    const lignesCommande = produits.map((line) => {
      const p = byId.get(line.produitId)!;
      total = total.add(p.prix.mul(line.quantite));
      return {
        nomProduit: p.nom,
        quantite: line.quantite,
        prixUnit: p.prix,
        imagePublicId: p.images[0]?.imagePublicId ?? null,
        produitId: p.id,
        couleurId: line.couleurId ?? null,
        tailleId: line.tailleId ?? null,
      };
    });

    const adresse = await tx.adresse.create({ data: addresse });

    const order = await tx.commande.create({
      data: {
        montant: total,
        clientId: userId,
        adresseId: adresse.id,
        lignesCommande: { create: lignesCommande },
        historique: {
          create: {
            ancienStatut: null,
            nouveauStatut: CommandeStatut.EN_COURS,
            modifieParId: userId,
            note: "Order created",
          },
        },
      },
      select: getOrderSelect(),
    });

    // The order starts as awaiting payment. It is marked paid only when Burst Brain Pay confirms the money
    // arrived (see paymentService), never because the customer says so.
    const paiement = await tx.paiementCommande.create({
      data: { commandeId: order.id, statut: "EN_COURS" },
    });

    await notifyAdmins(tx, {
      type: NotificationType.COMMANDE,
      objet: "New order",
      text: `A new order #${shortRef(order.id)} was placed (${total.toString()} NGN). Assign a delivery person once it is paid.`,
      url: "/admin/deliveries",
    });

    return { order, paiement };
  }, TX_OPTIONS);
}

export interface StatusActor {
  id: string;
  role: UserRole;
}

/**
 * Move an order to a new status. Enforces the lifecycle, the actor's role, and
 * writes the history entry in the same transaction. Cancelling returns the
 * reserved stock.
 *
 * `driverAssigned` must be true for a LIVREUR actor (checked by the caller
 * against the delivery assignment).
 */
export async function changeOrderStatus(
  db: PrismaClient,
  params: {
    orderId: string;
    to: CommandeStatut;
    actor: StatusActor;
    note?: string;
    driverAssigned?: boolean;
  }
) {
  const { orderId, to, actor, note, driverAssigned } = params;

  return db.$transaction(async (tx) => {
    const current = await tx.commande.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        statut: true,
        clientId: true,
        lignesCommande: { select: { produitId: true, quantite: true } },
      },
    });
    if (!current) throw new OrderError("ORDER_NOT_FOUND", "Order not found.");

    if (!canTransition(current.statut, to)) {
      throw new OrderError(
        "INVALID_TRANSITION",
        `Transition ${current.statut} -> ${to} is not allowed.`
      );
    }
    if (!roleCanTransition(actor.role, current.statut, to)) {
      throw new OrderError("FORBIDDEN", "You cannot perform this transition.");
    }
    if (actor.role === UserRole.LIVREUR && !driverAssigned) {
      throw new OrderError("FORBIDDEN", "This order is not assigned to you.");
    }
    // A customer may only close their own delivery. Someone else's order looks the same as one that does not exist.
    if (actor.role === UserRole.CLIENT && current.clientId !== actor.id) {
      throw new OrderError("ORDER_NOT_FOUND", "Order not found.");
    }

    // Guard against a concurrent change: only update if status is still what we read.
    const res = await tx.commande.updateMany({
      where: { id: orderId, statut: current.statut },
      data: { statut: to },
    });
    if (res.count === 0) {
      throw new OrderError("INVALID_TRANSITION", "The order was changed in the meantime.");
    }

    if (to === CommandeStatut.ANNULEE) {
      for (const line of current.lignesCommande) {
        if (line.produitId) {
          await tx.produit.update({
            where: { id: line.produitId },
            data: { qteStock: { increment: line.quantite } },
          });
        }
      }
    }

    await tx.historiqueStatutCommande.create({
      data: {
        commandeId: orderId,
        ancienStatut: current.statut,
        nouveauStatut: to,
        modifieParId: actor.id,
        note: note ?? null,
      },
    });

    // Tell the customer (unless they are the one acting). Their tracking page reads the same history rows.
    const link = `/client/orders/${orderId}/track`;
    if (current.clientId && actor.id !== current.clientId) {
      const copy: Partial<Record<CommandeStatut, { objet: string; text: string; url: string }>> = {
        [CommandeStatut.EN_LIVRAISON]: {
          objet: "Your order is on the way",
          text: "Your delivery person has started delivering your order. Follow them live on the map.",
          url: link,
        },
        [CommandeStatut.LIVREE]: {
          objet: "Your order has arrived",
          text: "Your delivery person says your order has been delivered. Please check it and confirm that you received it.",
          url: link,
        },
      };
      const c = copy[to];
      await tx.notification.create({
        data: {
          userId: current.clientId,
          type: to === CommandeStatut.EN_LIVRAISON || to === CommandeStatut.LIVREE ? NotificationType.LIVRAISON : NotificationType.COMMANDE,
          objet: c?.objet ?? "Update on your order",
          text: c?.text ?? `Your order is now: ${STATUS_LABELS_EN[to]}.`,
          urlRedirection: c?.url ?? "/client/orders",
        },
      });
    }

    // The owner sees every delivery, whoever ordered it.
    const forOwner: Partial<Record<CommandeStatut, { objet: string; text: string; url: string }>> = {
      [CommandeStatut.EN_LIVRAISON]: {
        objet: "Delivery started",
        text: `Order #${shortRef(orderId)} is now out for delivery. You can watch the delivery person live.`,
        url: `/admin/deliveries/${orderId}/track`,
      },
      [CommandeStatut.LIVREE]: {
        objet: "Order delivered",
        text: `The delivery person says order #${shortRef(orderId)} was delivered. It stays open until the customer confirms receipt.`,
        url: `/admin/deliveries/${orderId}/track`,
      },
      [CommandeStatut.RECUE]: {
        objet: "Order received",
        text: `The customer confirmed that they received order #${shortRef(orderId)}. The delivery is closed.`,
        url: "/admin/orders",
      },
    };
    const o = forOwner[to];
    if (o) await notifyAdmins(tx, { type: NotificationType.LIVRAISON, ...o });

    // Tell the delivery person when the customer closes the delivery.
    if (to === CommandeStatut.RECUE) {
      const livraison = await tx.livraison.findUnique({ where: { commandeId: orderId }, select: { livreurId: true } });
      if (livraison) {
        await tx.notification.create({
          data: {
            userId: livraison.livreurId,
            type: NotificationType.LIVRAISON,
            objet: "Delivery confirmed",
            text: `The customer confirmed that they received order #${shortRef(orderId)}. Thank you.`,
            urlRedirection: "/driver/deliveries",
          },
        });
      }
    }

    return tx.commande.findUniqueOrThrow({
      where: { id: orderId },
      select: getOrderSelect(),
    });
  }, TX_OPTIONS);
}

/**
 * Status timeline for an order. Only the business admin or the customer who
 * owns the order may read it.
 */
export async function getOrderHistory(
  db: PrismaClient | Prisma.TransactionClient,
  orderId: string,
  actor: StatusActor
) {
  const order = await db.commande.findUnique({
    where: { id: orderId },
    select: { id: true, clientId: true, statut: true },
  });
  if (!order) throw new OrderError("ORDER_NOT_FOUND", "Order not found.");

  if (actor.role !== UserRole.ADMIN && order.clientId !== actor.id) {
    throw new OrderError("FORBIDDEN", "Access denied.");
  }

  const entries = await db.historiqueStatutCommande.findMany({
    where: { commandeId: orderId },
    orderBy: { date: "asc" },
    select: {
      id: true,
      ancienStatut: true,
      nouveauStatut: true,
      note: true,
      date: true,
    },
  });

  return { orderId, currentStatus: order.statut, history: entries };
}
