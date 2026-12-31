"use client";

import { fmtNum } from "@/lib/numberFormat";
import { useState, useEffect, useRef } from "react";
import { useTranslations, useLocale } from "next-intl";
import ProductCard from "@/components/product/ProductCard";
import dynamic from "next/dynamic";

// Import Excel pulls in the xlsx library (~870 KB) — loaded only when a customer
// opens it, not with the storefront on every visit.
const ImportExcelModal = dynamic(() => import("@/components/cart/ImportExcelModal"), { ssr: false });
import { useSearch } from "@/hooks/useSearch";
import type { ProductWithPricing, ProductListResponse } from "@/types/product";

/** Sentinel for the special "Khuyến mãi" filter chip — distinct from a real category string or `null` ("Tất cả"). */
const PROMO_FILTER = "__promo__";

type GiveawayOption = ProductWithPricing["giveawayOptions"][number];
interface ProductCardInstance {
  key: string;
  product: ProductWithPricing;
  giveawayOverride: GiveawayOption | undefined;
}

export default function HomePage() {
  const t = useTranslations();
  const locale = useLocale();
  const { searchQuery, setSearchQuery } = useSearch();
  // Auto-focused on "Khuyến mãi" when the page opens, to surface deals first
  // (falls back to "Tất cả" when there are none — see isDefaultPromo).
  const [activeCategory, setActiveCategory] = useState<string | null>(PROMO_FILTER);
  const [products, setProducts] = useState<ProductWithPricing[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isImportOpen, setIsImportOpen] = useState(false);
  // True only while "Khuyến mãi" is the page-open default (not a customer click):
  // if that first load finds no promo items, fall back to "Tất cả" instead of
  // greeting the customer with an empty grid.
  const isDefaultPromo = useRef(true);

  const selectCategory = (category: string | null) => {
    isDefaultPromo.current = false;
    setActiveCategory(category);
  };

  // Fetch whenever search/category changes. Only typing in search is debounced
  // (250 ms); the first load and a tab click fetch right away.
  const lastSearch = useRef(searchQuery);
  useEffect(() => {
    const controller = new AbortController();
    const typing = searchQuery !== lastSearch.current;
    lastSearch.current = searchQuery;
    const timer = setTimeout(async () => {
      setIsLoading(true);
      let fallingBack = false;
      try {
        const params = new URLSearchParams();
        if (searchQuery) params.set("search", searchQuery);
        if (activeCategory === PROMO_FILTER) {
          params.set("promoOnly", "true");
          params.set("sort", "discount");
        } else if (activeCategory) {
          params.set("category", activeCategory);
          // A brand/category tab still shows every item in it, but ranks
          // the ones with a discount first (highest % first, e.g. 33% then
          // 27% then 24%), same "sort=discount" the API already supports.
          params.set("sort", "discount");
        }
        params.set("limit", "100");

        const res = await fetch(`/api/products?${params.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error("Failed to load products");
        const data: ProductListResponse & { categories: string[] } = await res.json();
        if (isDefaultPromo.current && activeCategory === PROMO_FILTER && !searchQuery) {
          isDefaultPromo.current = false;
          if (data.items.length === 0) {
            // Keep the spinner up through the refetch so the empty promo grid never flashes.
            fallingBack = true;
            setActiveCategory(null);
            return;
          }
        }
        setProducts(data.items);
        setTotal(data.total);
        setCategories(data.categories || []);
      } catch (err) {
        if (err instanceof Error && err.name !== "AbortError") {
          console.error("Failed to load products:", err);
        }
      } finally {
        if (!fallingBack) setIsLoading(false);
      }
    }, typing ? 250 : 0);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchQuery, activeCategory]);

  // One card PER selling-item + free-item pairing, not one card per product
  // with an in-card dropdown — a selling item with several giveaway options
  // (same or different promotion IDs) shows as that many separate cards, so
  // the customer can see and add each pairing independently (each becomes
  // its own cart line — see ProductCard's giveawayOverride/getCartLineKey).
  // An item with 0 or 1 option still renders exactly one card, unchanged.
  const cardInstances: ProductCardInstance[] = products.flatMap((product) =>
    product.giveawayOptions.length > 1
      ? product.giveawayOptions.map((giveawayOverride): ProductCardInstance => ({
          key: `${product.id}:${giveawayOverride.giveItemCode}`,
          product,
          giveawayOverride,
        }))
      : [{ key: String(product.id), product, giveawayOverride: undefined }]
  );

  return (
    <div className="page">
      <div className="container">
        {/* Hero Section — sized at ~70% of its original height (padding,
            margin and font sizes all scaled down together) so more product
            cards are visible without scrolling. */}
        <section style={{
          background: "linear-gradient(135deg, var(--color-primary) 0%, var(--color-primary-dark) 50%, #167872 100%)",
          borderRadius: "var(--radius-2xl)",
          padding: "2.1rem 1.75rem",
          marginBottom: "1.4rem",
          color: "white",
          position: "relative",
          overflow: "hidden",
        }} id="hero-section">
          <div style={{ position: "relative", zIndex: 1 }}>
            <h1 style={{
              fontSize: "clamp(1.05rem, 2.8vw, 1.575rem)",
              fontWeight: 800,
              marginBottom: "0.525rem",
              lineHeight: 1.2,
            }}>
              {locale === "vi"
                ? "Đặt hàng nhanh chóng & tiện lợi"
                : "Fast & Convenient Ordering"}
            </h1>
            <p style={{
              fontSize: "0.875rem",
              opacity: 0.9,
              maxWidth: "500px",
              lineHeight: 1.6,
            }}>
              {locale === "vi"
                ? "Duyệt sản phẩm, thêm vào giỏ hàng và đặt hàng trực tiếp. Đơn hàng sẽ được xử lý và xác nhận nhanh chóng."
                : "Browse products, add to cart and place orders directly. Orders are processed and confirmed quickly."}
            </p>
          </div>
          {/* Decorative circles — scaled down to match the smaller banner */}
          <div style={{
            position: "absolute", top: "-28px", right: "-28px",
            width: "140px", height: "140px", borderRadius: "50%",
            background: "rgba(255,255,255,0.08)",
          }} />
          <div style={{
            position: "absolute", bottom: "-42px", right: "70px",
            width: "105px", height: "105px", borderRadius: "50%",
            background: "rgba(255,255,255,0.05)",
          }} />
        </section>

        {/* Mobile Search */}
        <div style={{ marginBottom: "1.5rem" }} className="mobile-search">
          <div style={{ position: "relative" }}>
            <svg style={{
              position: "absolute", left: "1rem", top: "50%",
              transform: "translateY(-50%)", color: "var(--text-tertiary)",
              width: "18px", height: "18px",
            }} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              type="text"
              className="input"
              style={{
                paddingLeft: "2.75rem",
                borderRadius: "var(--radius-full)",
                background: "var(--bg-primary)",
              }}
              placeholder={t("product.searchPlaceholder")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              id="search-input"
            />
          </div>
        </div>

        {/* Category Filter */}
        {categories.length > 0 && (
          <div className="category-filter" style={{ marginBottom: "1.5rem" }} id="category-filter">
            <button
              className={`category-chip ${activeCategory === null ? "active" : ""}`}
              onClick={() => selectCategory(null)}
            >
              {t("common.all")}
            </button>
            <button
              id="promo-filter-chip"
              className={`category-chip category-chip--promo ${activeCategory === PROMO_FILTER ? "active" : ""}`}
              onClick={() => selectCategory(PROMO_FILTER)}
            >
              🔥 {t("product.promotion")}
            </button>
            {categories.map((cat) => (
              <button
                key={cat}
                className={`category-chip ${activeCategory === cat ? "active" : ""}`}
                onClick={() => selectCategory(activeCategory === cat ? null : cat)}
              >
                {cat}
              </button>
            ))}
          </div>
        )}

        {/* Product Count */}
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "1.5rem",
        }}>
          <h2 className="page__title" style={{ fontSize: "var(--text-xl)" }}>
            {t("nav.products")}
          </h2>
          <div style={{ display: "flex", alignItems: "center", gap: "1rem" }}>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setIsImportOpen(true)}
              id="excel-import-button"
            >
              📄 {t("import.button")}
            </button>
            <span style={{
              fontSize: "var(--text-sm)",
              color: "var(--text-tertiary)",
            }}>
              {fmtNum(total)} {locale === "vi" ? "sản phẩm" : "products"}
            </span>
          </div>
        </div>

        {isImportOpen && <ImportExcelModal isOpen={isImportOpen} onClose={() => setIsImportOpen(false)} />}

        {/* Product Grid */}
        {isLoading ? (
          <div style={{ textAlign: "center", padding: "4rem 2rem", color: "var(--text-tertiary)" }}>
            {t("common.loading")}
          </div>
        ) : cardInstances.length > 0 ? (
          <div className="product-grid" id="product-grid">
            {cardInstances.map(({ key, product, giveawayOverride }, index) => (
              <div
                key={key}
                style={{ animationDelay: `${index * 0.05}s` }}
              >
                <ProductCard product={product} giveawayOverride={giveawayOverride} />
              </div>
            ))}
          </div>
        ) : (
          <div style={{
            textAlign: "center",
            padding: "4rem 2rem",
            color: "var(--text-tertiary)",
          }}>
            <div style={{ fontSize: "3rem", marginBottom: "1rem" }}>🔍</div>
            <p style={{ fontWeight: 600, marginBottom: "0.5rem" }}>
              {t("common.noResults")}
            </p>
            <p style={{ fontSize: "0.875rem" }}>
              {t("product.noProducts")}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
