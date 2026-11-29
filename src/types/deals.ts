export interface SiteMeta {
  siteName: string;
  tagline: string;
  regionBadge: string;
  blackFridayTitle: string;
  blackFridaySubtitle: string;
  verificationSummary: string;
  verificationNotice: string;
  otherOffersTitle: string;
  otherOffersSubtitle: string;
  lastBotRun?: string;
  lastBotProvider?: string;
}

export interface Category {
  id: string;
  slug: string;
  name: string;
  navLabel: string;
}

export interface Deal {
  id: string;
  section: 'black-friday' | 'other';
  categoryId: string;
  categorySlug: string;
  categoryName: string;
  store: string;
  storeInitial: string;
  brandColor: string;
  badgeLabel?: string;
  discountBadge?: string;
  title: string;
  image: string;
  imageAlt: string;
  oldPrice: number | null;
  price: number;
  currency: string;
  savingsPercent: number | null;
  savingsLabel: string;
  description?: string;
  note: string;
  url: string;
  ctaLabel: string;
  rel: string;
  status?: 'available' | 'unavailable' | 'unverified';
  lastCheckedAt?: string;
}

export interface CatalogData {
  meta: SiteMeta;
  categories: Category[];
  blackFridayDeals: Deal[];
  otherDeals: Deal[];
}
