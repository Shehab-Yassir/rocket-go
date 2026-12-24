import "server-only";
import { db } from "@/lib/db";
import { isOpenAt, validateOpeningHours } from "@/lib/catalog/opening-hours";
import { parseSocialLinks, type SocialLinks } from "@/lib/catalog/shop-contact";

/**
 * Customer-facing catalog reads (the browsing UI arrives in Phase 4). Only APPROVED merchants, only products that
 * are not archived and sit in an active category are returned, and only public fields: no owner ids, no phone numbers
 * of the owner account, no review or tier data. A shop whose OWNER account is suspended is hidden too, even though
 * its own review status stays APPROVED (reactivating the account brings it back).
 */
export async function listPublicMerchants(filter: { q?: string; businessType?: string } = {}, at: Date = new Date()) {
  const q = (filter.q ?? "").trim().slice(0, 60);
  const rows = await db.merchant.findMany({
    where: {
      status: "APPROVED",
      owner: { status: "ACTIVE" }, // a suspended owner account hides the shop from customers
      ...(filter.businessType ? { businessType: filter.businessType } : {}),
      ...(q ? { name: { contains: q, mode: "insensitive" as const } } : {}),
    },
    orderBy: [{ name: "asc" }],
    take: 100,
    select: { id: true, name: true, description: true, businessType: true, address: true, openingHours: true, imageKey: true },
  });
  return rows.map((r) => {
    const hours = r.openingHours === null ? null : validateOpeningHours(r.openingHours);
    return { id: r.id, name: r.name, description: r.description, businessType: r.businessType, address: r.address, hasImage: r.imageKey !== null, isOpen: isOpenAt(hours?.ok ? hours.value : null, at) };
  });
}

export async function getPublicMenu(merchantId: string, filter: { q?: string; categoryId?: string } = {}) {
  const shop = await db.merchant.findFirst({ where: { id: merchantId, status: "APPROVED", owner: { status: "ACTIVE" } }, select: { id: true, name: true, description: true } });
  if (!shop) return null;
  const q = (filter.q ?? "").trim().slice(0, 60);
  const products = await db.product.findMany({
    where: {
      merchantId: shop.id,
      archivedAt: null,
      category: { isActive: true, archivedAt: null, OR: [{ parentId: null }, { parent: { isActive: true, archivedAt: null } }] },
      ...(filter.categoryId ? { categoryId: filter.categoryId } : {}),
      ...(q ? { nameAr: { contains: q, mode: "insensitive" as const } } : {}),
    },
    orderBy: [{ category: { sortOrder: "asc" } }, { nameAr: "asc" }],
    take: 300,
    select: { id: true, nameAr: true, description: true, priceCents: true, isAvailable: true, categoryId: true, imageKey: true },
  });
  // hasImage is what the public types expect; the storage key itself never leaves the server.
  return { merchant: shop, products: products.map((p) => ({ id: p.id, nameAr: p.nameAr, description: p.description, priceCents: p.priceCents, isAvailable: p.isAvailable, categoryId: p.categoryId, hasImage: p.imageKey !== null })) };
}

/**
 * Public contact details of one shop: the business phone, the extra contact numbers an admin set, and the social
 * links. Only APPROVED shops with an ACTIVE owner are visible, exactly like the catalog reads above.
 */
export async function getPublicShopContact(merchantId: string): Promise<{ phones: string[]; social: SocialLinks } | null> {
  const shop = await db.merchant.findFirst({
    where: { id: merchantId, status: "APPROVED", owner: { status: "ACTIVE" } },
    select: { phone: true, contactPhones: true, socialLinks: true },
  });
  if (!shop) return null;
  const phones = [...(shop.phone ? [shop.phone] : []), ...shop.contactPhones];
  return { phones: [...new Set(phones)], social: parseSocialLinks(shop.socialLinks) };
}
