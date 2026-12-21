import * as L from "leaflet";
import {
  Timestamp,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  type DocumentData,
  type QuerySnapshot,
  type QueryDocumentSnapshot,
  type QueryConstraint
} from "firebase/firestore";
import { auth } from "./firebase";
import { cachedFirestoreRequest, invalidateFirestoreCache } from "./firestore-request-cache";
import hostelIcon from "./assets/hostel.png";
import "./style.css";

type SourceCollection = "accommodations" | "hostels";
type PageKey = "home" | "find" | "map" | "saved" | "listings" | "requests" | "list" | "moderation";
type MediaItem = {
  type: "image" | "video";
  url: string;
  publicId: string;
  caption: string;
};

type AccommodationListing = {
  id: string;
  source: SourceCollection;
  hostelId: string;
  hostelName: string;
  description: string;
  universityId: string;
  campusId: string | null;
  area: string;
  address: string;
  ownerUid: string;
  moderationStatus: string;
  availabilityStatus: string;
  latitude: number;
  longitude: number;
  rentMonthly: number | null;
  rentSemester: number | null;
  depositAmount: number | null;
  accommodationType: string;
  selfContained: boolean;
  totalRooms: number | null;
  vacantRooms: number | null;
  availableBeds: number | null;
  roommateRequired: boolean;
  roommateArrangement: string;
  availableSharedSpaces: number | null;
  contactName: string;
  contactPhone: string;
  contactMethod: string;
  includesWater: boolean;
  includesElectricity: boolean;
  waterAvailable: boolean;
  water24h: boolean;
  wifi: boolean;
  security: string;
  furnished: boolean;
  parking: boolean;
  laundry: boolean;
  amenities: string[];
  additionalCharges: string[];
  media: MediaItem[];
  coverPhotoUrl: string;
  videoTour: MediaItem | null;
  nearestDestinationId: string;
  verificationStatus: string;
  verifiedBy: string | null;
  verifiedAt: unknown;
  createdAt: unknown;
  updatedAt: unknown;
  lastConfirmedAt: unknown;
  availableFrom: unknown;
};

type AccommodationContext = {
  app: HTMLElement;
  uid: string;
  universityId: string;
  campusId: string | null;
  canManageListings: () => boolean;
  onBack: () => void;
};

type CampusDestination = {
  id: string;
  label: string;
  lat: number;
  lng: number;
};

type WalkingRoute = {
  provider: "OpenRouteService";
  destinationId: string;
  distanceMeters: number;
  durationSeconds: number;
  coordinates: [number, number][];
  fetchedAt: number;
};

type ListingPage = {
  records: AccommodationListing[];
  cursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
};

const db = getFirestore();
const PAGE_SIZE = 12;
const MAX_PHOTOS = 10;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 30;
const ROUTE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ORS_API_KEY = import.meta.env.VITE_ORS_API_KEY;
const CLOUDINARY_CLOUD_NAME = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME;
const CLOUDINARY_IMAGE_PRESET = import.meta.env.VITE_CLOUDINARY_IMAGE_PRESET;
const CLOUDINARY_VIDEO_PRESET = import.meta.env.VITE_CLOUDINARY_VIDEO_PRESET;
const DEFAULT_COVER = hostelIcon;
const CAMPUS_DESTINATIONS: CampusDestination[] = [
  { id: "maseno-main", label: "Maseno University campus centre", lat: -0.00368, lng: 34.6089 },
  { id: "siriba-gate", label: "Siriba Gate", lat: -0.003512557416272161, lng: 34.60378890590884 }
];
let context: AccommodationContext | null = null;
let currentPage: PageKey = "home";
let listings: AccommodationListing[] = [];
let newListingsCursor: QueryDocumentSnapshot<DocumentData> | null = null;
let legacyListingsCursor: QueryDocumentSnapshot<DocumentData> | null = null;
let hasMoreNewListings = true;
let hasMoreLegacyListings = true;
let isLoadingListings = false;
let activeMap: L.Map | null = null;
let activeRouteLine: L.Polyline | null = null;
let activeDestinationMarker: L.Marker | null = null;
let activeMapMarkers: L.LayerGroup | null = null;
let mapMoveTimer = 0;
let activeRouteController: AbortController | null = null;
let routeRequestId = 0;
let mapListings: AccommodationListing[] = [];
let mapNewCursor: QueryDocumentSnapshot<DocumentData> | null = null;
let mapLegacyCursor: QueryDocumentSnapshot<DocumentData> | null = null;
let mapHasMoreNew = true;
let mapHasMoreLegacy = true;
let isLoadingMapListings = false;
let mapRefreshPending = false;
let selectedListing: AccommodationListing | null = null;
const routeMemoryCache = new Map<string, WalkingRoute>();
const activeSubmissions = new Set<string>();

function invalidateListingCaches(): void {
  invalidateFirestoreCache("accommodation:list:");
  invalidateFirestoreCache("accommodation:map:");
  invalidateFirestoreCache("accommodation:map-legacy:");
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character] ?? character);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function asNumber(value: unknown): number | null {
  return isFiniteNumber(value) ? value : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeListing(
  id: string,
  data: DocumentData,
  source: SourceCollection
): AccommodationListing | null {
  const latitude = asNumber(source === "hostels" ? data.lat : data.latitude);
  const longitude = asNumber(source === "hostels" ? data.lng : data.longitude);
  if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return null;
  }

  if (source === "hostels") {
    return {
      id,
      source,
      hostelId: id,
      hostelName: asString(data.name) || "Campus hostel",
      description: "",
      universityId: "maseno-university",
      campusId: null,
      area: "",
      address: "",
      ownerUid: asString(data.ownerUid),
      moderationStatus: "legacy",
      availabilityStatus: "unknown",
      latitude,
      longitude,
      rentMonthly: asNumber(data.rent),
      rentSemester: null,
      depositAmount: null,
      accommodationType: "unknown",
      selfContained: false,
      totalRooms: null,
      vacantRooms: null,
      availableBeds: null,
      roommateRequired: false,
      roommateArrangement: "",
      availableSharedSpaces: null,
      contactName: "",
      contactPhone: "",
      contactMethod: "phone",
      includesWater: data.water === true,
      includesElectricity: false,
      waterAvailable: data.water === true,
      water24h: false,
      wifi: data.wifi === true,
      security: "",
      furnished: false,
      parking: false,
      laundry: false,
      amenities: [],
      additionalCharges: [],
      media: [],
      coverPhotoUrl: "",
      videoTour: null,
      nearestDestinationId: "maseno-main",
      verificationStatus: "unverified",
      verifiedBy: null,
      verifiedAt: null,
      createdAt: data.createdAt ?? null,
      updatedAt: data.updatedAt ?? null,
      lastConfirmedAt: null,
      availableFrom: null
    };
  }

  const media = Array.isArray(data.media)
    ? data.media.filter((item: unknown): item is MediaItem =>
      typeof item === "object"
      && item !== null
      && "url" in item
      && typeof item.url === "string"
      && "publicId" in item
      && typeof item.publicId === "string"
      && "type" in item
      && (item.type === "image" || item.type === "video")
    )
    : [];
  const videoTour = typeof data.videoTour === "object" && data.videoTour !== null
    ? data.videoTour as MediaItem
    : null;

  return {
    id,
    source,
    hostelId: asString(data.hostelId) || id,
    hostelName: asString(data.hostelName) || "Campus hostel",
    description: asString(data.description),
    universityId: asString(data.universityId),
    campusId: typeof data.campusId === "string" ? data.campusId : null,
    area: asString(data.area),
    address: asString(data.address),
    ownerUid: asString(data.ownerUid),
    moderationStatus: asString(data.moderationStatus),
    availabilityStatus: asString(data.availabilityStatus),
    latitude,
    longitude,
    rentMonthly: asNumber(data.rentMonthly),
    rentSemester: asNumber(data.rentSemester),
    depositAmount: asNumber(data.depositAmount),
    accommodationType: asString(data.accommodationType),
    selfContained: data.selfContained === true,
    totalRooms: asNumber(data.totalRooms),
    vacantRooms: asNumber(data.vacantRooms),
    availableBeds: asNumber(data.availableBeds),
    roommateRequired: data.roommateRequired === true,
    roommateArrangement: asString(data.roommateArrangement),
    availableSharedSpaces: asNumber(data.availableSharedSpaces),
    contactName: asString(data.contactName),
    contactPhone: asString(data.contactPhone),
    contactMethod: asString(data.contactMethod),
    includesWater: data.includesWater === true,
    includesElectricity: data.includesElectricity === true,
    waterAvailable: data.waterAvailable === true,
    water24h: data.water24h === true,
    wifi: data.wifi === true,
    security: asString(data.security),
    furnished: data.furnished === true,
    parking: data.parking === true,
    laundry: data.laundry === true,
    amenities: Array.isArray(data.amenities)
      ? data.amenities.filter((item: unknown): item is string =>
        typeof item === "string" && !item.startsWith("Charge: ")
      )
      : [],
    additionalCharges: Array.isArray(data.additionalCharges)
      ? data.additionalCharges.filter((item: unknown): item is string => typeof item === "string")
      : Array.isArray(data.amenities)
        ? data.amenities.filter((item: unknown): item is string =>
          typeof item === "string" && item.startsWith("Charge: ")
        ).map((item) => item.slice(8))
        : [],
    media,
    coverPhotoUrl: asString(data.coverPhotoUrl),
    videoTour,
    nearestDestinationId: asString(data.nearestDestinationId) || "maseno-main",
    verificationStatus: asString(data.verificationStatus) || "unverified",
    verifiedBy: typeof data.verifiedBy === "string" ? data.verifiedBy : null,
    verifiedAt: data.verifiedAt ?? null,
    createdAt: data.createdAt ?? null,
    updatedAt: data.updatedAt ?? null,
    lastConfirmedAt: data.lastConfirmedAt ?? null,
    availableFrom: data.availableFrom ?? null
  };
}

function formatCurrency(value: number | null): string {
  return value === null ? "Not provided" : `KES ${value.toLocaleString("en-KE")}`;
}

function formatDate(value: unknown): string {
  if (value instanceof Timestamp) return value.toDate().toLocaleDateString();
  if (value instanceof Date) return value.toLocaleDateString();
  return "Not available";
}

function getDestination(destinationId: string): CampusDestination {
  return CAMPUS_DESTINATIONS.find((destination) => destination.id === destinationId)
    ?? CAMPUS_DESTINATIONS[0];
}

function straightLineDistanceMeters(
  start: { latitude: number; longitude: number },
  end: { lat: number; lng: number }
): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const deltaLat = radians(end.lat - start.latitude);
  const deltaLng = radians(end.lng - start.longitude);
  const a = Math.sin(deltaLat / 2) ** 2
    + Math.cos(radians(start.latitude)) * Math.cos(radians(end.lat)) * Math.sin(deltaLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function routeCacheKey(listing: AccommodationListing, destination: CampusDestination): string {
  return [
    listing.latitude.toFixed(5),
    listing.longitude.toFixed(5),
    destination.id,
    destination.lat.toFixed(5),
    destination.lng.toFixed(5)
  ].join(":");
}

function readCachedRoute(key: string): WalkingRoute | null {
  const memoryValue = routeMemoryCache.get(key);
  if (memoryValue && Date.now() - memoryValue.fetchedAt < ROUTE_CACHE_TTL_MS) return memoryValue;
  try {
    const stored = localStorage.getItem(`campus-connect-route:${key}`);
    if (!stored) return null;
    const parsed = JSON.parse(stored) as WalkingRoute;
    if (
      parsed.provider !== "OpenRouteService"
      || !isFiniteNumber(parsed.distanceMeters)
      || !isFiniteNumber(parsed.durationSeconds)
      || !isFiniteNumber(parsed.fetchedAt)
      || parsed.fetchedAt > Date.now()
      || Date.now() - parsed.fetchedAt >= ROUTE_CACHE_TTL_MS
      || !Array.isArray(parsed.coordinates)
      || parsed.coordinates.some((point) =>
        !Array.isArray(point)
        || point.length !== 2
        || !isFiniteNumber(point[0])
        || !isFiniteNumber(point[1])
      )
    ) {
      localStorage.removeItem(`campus-connect-route:${key}`);
      return null;
    }
    routeMemoryCache.set(key, parsed);
    return parsed;
  } catch (error) {
    console.warn("Could not read the local walking-route cache:", error);
    return null;
  }
}

async function getWalkingRoute(
  listing: AccommodationListing,
  destination: CampusDestination,
  signal: AbortSignal
): Promise<WalkingRoute> {
  const key = routeCacheKey(listing, destination);
  const cached = readCachedRoute(key);
  if (cached) return cached;
  if (!ORS_API_KEY) {
    throw new Error("Walking directions are not configured. Add a restricted OpenRouteService key to VITE_ORS_API_KEY.");
  }

  let response: Response;
  try {
    response = await fetch("https://api.openrouteservice.org/v2/directions/foot-walking", {
      method: "POST",
      headers: {
        Authorization: ORS_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        coordinates: [
          [listing.longitude, listing.latitude],
          [destination.lng, destination.lat]
        ],
        instructions: false,
        geometry: true
      }),
      signal
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error("Walking directions are temporarily unavailable. Check your connection and try again.");
  }
  if (response.status === 429) {
    const retryAfter = response.headers.get("Retry-After");
    throw new Error(`Walking route quota or rate limit reached.${retryAfter ? ` Try again in ${retryAfter} seconds.` : " Try again later."}`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error("Walking directions rejected the configured key or account quota. Check the restricted OpenRouteService key and plan.");
  }
  if (!response.ok) {
    throw new Error(`Walking directions service returned HTTP ${response.status}.`);
  }

  const data = await response.json() as {
    features?: Array<{
      properties?: { summary?: { distance?: number; duration?: number } };
      geometry?: { coordinates?: unknown };
    }>;
    routes?: Array<{
      summary?: { distance?: number; duration?: number };
      geometry?: { coordinates?: unknown };
    }>;
  };
  const feature = data.features?.[0];
  const summary = feature?.properties?.summary ?? data.routes?.[0]?.summary;
  const rawCoordinates = feature?.geometry?.coordinates ?? data.routes?.[0]?.geometry?.coordinates;
  const coordinates = Array.isArray(rawCoordinates)
    ? rawCoordinates.filter((point: unknown): point is [number, number] =>
      Array.isArray(point)
      && point.length >= 2
      && isFiniteNumber(point[0])
      && isFiniteNumber(point[1])
    )
    : [];
  if (
    !isFiniteNumber(summary?.distance)
    || summary.distance <= 0
    || !isFiniteNumber(summary.duration)
    || summary.duration <= 0
  ) {
    throw new Error("Walking directions returned no usable route distance or duration.");
  }

  const result: WalkingRoute = {
    provider: "OpenRouteService",
    destinationId: destination.id,
    distanceMeters: summary.distance,
    durationSeconds: summary.duration,
    coordinates,
    fetchedAt: Date.now()
  };
  routeMemoryCache.set(key, result);
  try {
    localStorage.setItem(`campus-connect-route:${key}`, JSON.stringify(result));
  } catch (error) {
    console.warn("Could not save the local walking-route cache:", error);
  }
  return result;
}

function destroyMap(): void {
  routeRequestId += 1;
  activeRouteController?.abort();
  activeRouteController = null;
  if (mapMoveTimer) window.clearTimeout(mapMoveTimer);
  mapMoveTimer = 0;
  activeMapMarkers?.clearLayers();
  activeMapMarkers = null;
  activeMap?.remove();
  activeMap = null;
  activeRouteLine = null;
  activeDestinationMarker = null;
}

function renderShell(title: string, content: string): void {
  if (!context) return;
  destroyMap();
  const pages: Array<[PageKey, string]> = [
    ["home", "Accommodation Home"],
    ["find", "Find Hostels"],
    ["map", "Map View"],
    ["saved", "Saved Hostels"],
    ["listings", "My Listings"],
    ["requests", "Viewing Requests"],
    ["list", "List a Hostel"]
  ];
  if (context.canManageListings()) pages.push(["moderation", "Moderation"]);

  context.app.innerHTML = `
    <main class="accommodation-page min-h-screen bg-gradient-to-br from-gray-950 via-purple-950/30 to-gray-950 text-white/90 px-4 py-5 sm:px-6">
      <div class="mx-auto max-w-7xl">
        <header class="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <button type="button" class="acc-secondary" data-acc-back>Back</button>
            <div>
              <p class="m-0 text-xs uppercase tracking-[0.2em] text-purple-300">Campus Connect</p>
              <h1 class="m-0 text-2xl font-bold text-white">Accommodation</h1>
            </div>
          </div>
          <p class="m-0 text-sm text-white/60">${escapeHtml(title)}</p>
        </header>
        <nav class="accommodation-nav mb-6" aria-label="Accommodation navigation">
          ${pages.map(([key, label]) => `
            <button type="button" data-acc-page="${key}" class="${currentPage === key ? "active" : ""}">
              ${escapeHtml(label)}
            </button>
          `).join("")}
        </nav>
        <section id="accommodationContent" aria-live="polite">${content}</section>
      </div>
    </main>
  `;
  context.app.querySelector("[data-acc-back]")?.addEventListener("click", context.onBack);
  context.app.querySelectorAll<HTMLButtonElement>("[data-acc-page]").forEach((button) => {
    button.addEventListener("click", () => {
      const next = button.dataset.accPage as PageKey;
      void openPage(next);
    });
  });
}

export async function openAccommodationModule(nextContext: AccommodationContext, initialPage: PageKey = "home"): Promise<void> {
  context = nextContext;
  currentPage = "home";
  listings = [];
  newListingsCursor = null;
  legacyListingsCursor = null;
  hasMoreNewListings = true;
  hasMoreLegacyListings = nextContext.universityId === "maseno-university";
  selectedListing = null;
  await openPage(initialPage);
}

async function openPage(page: PageKey): Promise<void> {
  if (!context) return;
  currentPage = page;
  if (page === "home") return renderHome();
  if (page === "find") return renderFindPage();
  if (page === "map") return renderMapPage();
  if (page === "saved") return renderSavedPage();
  if (page === "listings") return renderMyListingsPage();
  if (page === "requests") return renderRequestsPage();
  if (page === "list") return renderListingForm();
  return renderModerationPage();
}

function renderHome(): void {
  renderShell("Discover safe places to live near campus", `
    <section class="accommodation-hero">
      <div>
        <p class="mb-2 text-sm font-semibold uppercase tracking-widest text-purple-300">Your campus, your home</p>
        <h2 class="m-0 text-3xl font-extrabold text-white sm:text-4xl">Find a place that fits your life.</h2>
        <p class="mt-3 max-w-2xl text-white/65">Explore student accommodation, compare practical details, view walking routes and request a viewing directly from a listing.</p>
        <div class="mt-5 flex flex-wrap gap-3">
          <button type="button" class="acc-primary" data-acc-page="find">Find Hostels</button>
          <button type="button" class="acc-secondary" data-acc-page="map">Explore Map</button>
        </div>
      </div>
      <div class="accommodation-hero-mark" aria-hidden="true">⌂</div>
    </section>
    <div class="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      ${[
        ["Find hostels", "Filter listings by price, room type, availability and facilities.", "find", "⌕"],
        ["Saved hostels", "Keep a shortlist of places you want to compare.", "saved", "♡"],
        ["My listings", "Manage your accommodation listings and availability.", "listings", "⌂"],
        ["Viewing requests", "Track requested, confirmed and alternative viewing times.", "requests", "◷"],
        ["List a hostel", "Publish a listing for administrator review.", "list", "+"],
        ["Map view", "See approved accommodation around campus.", "map", "⌖"]
      ].map(([label, description, page, icon]) => `
        <button type="button" class="accommodation-tile" data-acc-page="${page}">
          <span class="accommodation-tile-icon" aria-hidden="true">${icon}</span>
          <span class="block text-lg font-bold text-white">${label}</span>
          <span class="mt-1 block text-sm text-white/60">${description}</span>
        </button>
      `).join("")}
      ${context?.canManageListings() ? `
        <button type="button" class="accommodation-tile" data-acc-page="moderation">
          <span class="accommodation-tile-icon" aria-hidden="true">✓</span>
          <span class="block text-lg font-bold text-white">Moderation</span>
          <span class="mt-1 block text-sm text-white/60">Review listings, verify properties and handle reports.</span>
        </button>
      ` : ""}
    </div>
  `);
}

function renderFindPage(): void {
  renderShell("Browse approved listings and legacy campus records", `
    <form id="accommodationFilters" class="accommodation-filters">
      <label>Search name or area<input name="search" type="search" placeholder="Hostel or neighbourhood"></label>
      <label>Min monthly rent<input name="minRent" type="number" min="0" inputmode="numeric" placeholder="Any"></label>
      <label>Max monthly rent<input name="maxRent" type="number" min="0" inputmode="numeric" placeholder="Any"></label>
      <label>Accommodation type
        <select name="type">
          <option value="">Any type</option>
          <option value="bedsitter">Bedsitter</option>
          <option value="single">Single room</option>
          <option value="double">Double room</option>
          <option value="one-bedroom">One-bedroom</option>
          <option value="two-bedroom">Two-bedroom</option>
          <option value="shared">Shared room</option>
        </select>
      </label>
      <label>Availability
        <select name="availability">
          <option value="">Any</option>
          <option value="available">Available</option>
          <option value="full">Full</option>
        </select>
      </label>
      <label>Minimum vacant rooms<input name="vacantRooms" type="number" min="0" inputmode="numeric" placeholder="Any"></label>
      <label>Maximum direct distance (km)<input name="distance" type="number" min="0" step="0.5" inputmode="decimal" placeholder="Any"></label>
      <label class="accommodation-check"><input name="selfContained" type="checkbox"> Self-contained</label>
      <label class="accommodation-check"><input name="roommateRequired" type="checkbox"> Roommate wanted</label>
      <label class="accommodation-check"><input name="wifi" type="checkbox"> Wi-Fi</label>
      <label class="accommodation-check"><input name="water" type="checkbox"> Water available</label>
      <label class="accommodation-check"><input name="security" type="checkbox"> Security details listed</label>
      <p class="col-span-full m-0 text-xs text-white/50">Filters apply to the currently loaded pages. Load more to search further. The distance filter is a clearly labelled straight-line radius, not a walking route.</p>
    </form>
    <div id="accommodationResults" class="mt-5"></div>
    <div class="mt-5 text-center"><button type="button" id="loadMoreListings" class="acc-secondary">Load more listings</button></div>
  `);
  context?.app.querySelector<HTMLFormElement>("#accommodationFilters")?.addEventListener("input", renderListingResults);
  context?.app.querySelector<HTMLFormElement>("#accommodationFilters")?.addEventListener("change", renderListingResults);
  context?.app.querySelector("#loadMoreListings")?.addEventListener("click", async () => {
    try {
      await loadNextListingsPage();
      renderListingResults();
    } catch (error) {
      console.error("Could not load more accommodation listings:", error);
      const results = context?.app.querySelector<HTMLElement>("#accommodationResults");
      if (results) results.innerHTML = '<div class="accommodation-error">Could not load more listings. Check your connection and permissions.</div>';
    }
  });
  void (async () => {
    try {
      if (!listings.length) await loadNextListingsPage();
      renderListingResults();
    } catch (error) {
      console.error("Could not load accommodation listings:", error);
      const results = context?.app.querySelector<HTMLElement>("#accommodationResults");
      if (results) results.innerHTML = '<div class="accommodation-error">Could not load listings. Check your connection and permissions.</div>';
    }
  })();
}

async function loadNextListingsPage(): Promise<void> {
  if (!context || isLoadingListings || (!hasMoreNewListings && !hasMoreLegacyListings)) return;
  isLoadingListings = true;
  const requests: Promise<ListingPage>[] = [];

  if (hasMoreNewListings) {
    const constraints: QueryConstraint[] = [
      where("universityId", "==", context.universityId),
      where("moderationStatus", "==", "approved"),
      orderBy("createdAt", "desc"),
      limit(PAGE_SIZE)
    ];
    if (newListingsCursor) constraints.splice(3, 0, startAfter(newListingsCursor));
    const cacheKey = `accommodation:list:${context.uid}:${context.universityId}:${newListingsCursor?.id ?? "first"}`;
    requests.push(
      cachedFirestoreRequest(cacheKey, () =>
        getDocs(query(collection(db, "accommodations"), ...constraints)), 15_000
      ).then((snapshot) => ({
        records: snapshot.docs
          .map((item) => normalizeListing(item.id, item.data(), "accommodations"))
          .filter((item): item is AccommodationListing => item !== null),
        cursor: snapshot.docs.at(-1) ?? null,
        hasMore: snapshot.size === PAGE_SIZE
      }))
    );
  }

  if (hasMoreLegacyListings && context.universityId === "maseno-university") {
    const constraints: QueryConstraint[] = [limit(PAGE_SIZE)];
    if (legacyListingsCursor) constraints.unshift(startAfter(legacyListingsCursor));
    const cacheKey = `accommodation:legacy:${context.uid}:${legacyListingsCursor?.id ?? "first"}`;
    requests.push(
      cachedFirestoreRequest(cacheKey, () =>
        getDocs(query(collection(db, "hostels"), ...constraints)), 15_000
      ).then((snapshot) => ({
        records: snapshot.docs
          .map((item) => normalizeListing(item.id, item.data(), "hostels"))
          .filter((item): item is AccommodationListing => item !== null),
        cursor: snapshot.docs.at(-1) ?? null,
        hasMore: snapshot.size === PAGE_SIZE
      }))
    );
  }

  const results = await Promise.allSettled(requests);
  let successfulReads = 0;
  let requestIndex = 0;
  for (const result of results) {
    const source = requests.length === 2 ? (requestIndex === 0 ? "accommodations" : "hostels") : (
      hasMoreNewListings ? "accommodations" : "hostels"
    );
    requestIndex += 1;
    if (result.status === "rejected") {
      console.error(`Could not load ${source} listings:`, result.reason);
      if (source === "accommodations") hasMoreNewListings = false;
      else hasMoreLegacyListings = false;
      continue;
    }
    successfulReads += 1;
    if (source === "accommodations") {
      newListingsCursor = result.value.cursor;
      hasMoreNewListings = result.value.hasMore;
    } else {
      legacyListingsCursor = result.value.cursor;
      hasMoreLegacyListings = result.value.hasMore;
    }
    const ids = new Set(listings.map((item) => `${item.source}:${item.id}`));
    for (const listing of result.value.records) {
      if (!ids.has(`${listing.source}:${listing.id}`)) listings.push(listing);
    }
  }
  isLoadingListings = false;
  if (requests.length > 0 && successfulReads === 0 && listings.length === 0) {
    throw new Error("Could not load accommodation listings. Check your connection and Firestore access.");
  }
}

function renderListingResults(): void {
  const results = context?.app.querySelector<HTMLElement>("#accommodationResults");
  if (!results) return;
  const form = context?.app.querySelector<HTMLFormElement>("#accommodationFilters");
  const values = form ? new FormData(form) : new FormData();
  const search = String(values.get("search") ?? "").trim().toLowerCase();
  const minRentRaw = String(values.get("minRent") ?? "").trim();
  const maxRentRaw = String(values.get("maxRent") ?? "").trim();
  const minRent = minRentRaw ? Number(minRentRaw) : 0;
  const maxRent = maxRentRaw ? Number(maxRentRaw) : Number.POSITIVE_INFINITY;
  const type = String(values.get("type") ?? "");
  const availability = String(values.get("availability") ?? "");
  const minVacantRaw = String(values.get("vacantRooms") ?? "").trim();
  const distanceRaw = String(values.get("distance") ?? "").trim();
  const minVacant = minVacantRaw ? Number(minVacantRaw) : 0;
  const maxDistance = distanceRaw ? Number(distanceRaw) : Number.POSITIVE_INFINITY;
  const filtered = listings.filter((listing) => {
    const searchText = `${listing.hostelName} ${listing.area} ${listing.address}`.toLowerCase();
    const directKm = straightLineDistanceMeters(listing, getDestination("maseno-main")) / 1000;
    return (!search || searchText.includes(search))
      && (!minRentRaw || (listing.rentMonthly !== null && listing.rentMonthly >= minRent))
      && (!maxRentRaw || (listing.rentMonthly !== null && listing.rentMonthly <= maxRent))
      && (!type || listing.accommodationType === type)
      && (!availability || listing.availabilityStatus === availability)
      && (!minVacantRaw || (listing.vacantRooms !== null && listing.vacantRooms >= minVacant))
      && directKm <= maxDistance
      && (!values.has("selfContained") || listing.selfContained)
      && (!values.has("roommateRequired") || listing.roommateRequired)
      && (!values.has("wifi") || listing.wifi)
      && (!values.has("water") || listing.waterAvailable)
      && (!values.has("security") || Boolean(listing.security));
  });
  results.innerHTML = `
    <p class="mb-3 text-sm text-white/60">${filtered.length} matches in ${listings.length} loaded listings.</p>
    ${filtered.length
      ? `<div class="accommodation-listing-grid">${filtered.map(renderListingCard).join("")}</div>`
      : '<div class="accommodation-empty">No matching listings in the loaded pages. Adjust filters or load more.</div>'}
  `;
  bindListingCardActions(results, filtered);
  const loadMore = context?.app.querySelector<HTMLButtonElement>("#loadMoreListings");
  if (loadMore) {
    loadMore.disabled = isLoadingListings || (!hasMoreNewListings && !hasMoreLegacyListings);
    loadMore.textContent = isLoadingListings ? "Loading..." : (
      hasMoreNewListings || hasMoreLegacyListings ? "Load more listings" : "All available listings loaded"
    );
  }
}

function renderListingCard(listing: AccommodationListing): string {
  const image = listing.coverPhotoUrl || listing.media.find((item) => item.type === "image")?.url || DEFAULT_COVER;
  const verified = listing.verificationStatus === "verified";
  const directKm = straightLineDistanceMeters(listing, getDestination("maseno-main")) / 1000;
  return `
    <article class="accommodation-card">
      <button type="button" class="accommodation-card-image" data-acc-action="details" data-listing-id="${escapeHtml(listing.id)}" data-source="${listing.source}" aria-label="View ${escapeHtml(listing.hostelName)}">
        <img src="${escapeHtml(image)}" alt="${escapeHtml(listing.hostelName)}" loading="lazy" onerror="this.src='${escapeHtml(DEFAULT_COVER)}'">
      </button>
      <div class="accommodation-card-body">
        <div class="flex items-start justify-between gap-2">
          <h3 class="m-0 text-lg font-bold text-white">${escapeHtml(listing.hostelName)}</h3>
          ${verified ? '<span class="accommodation-badge verified">Verified</span>' : ""}
        </div>
        <p class="mb-2 mt-1 text-sm text-white/60">${escapeHtml(listing.area || listing.address || "Location not provided")}</p>
        <p class="mb-2 text-base font-semibold text-purple-200">${escapeHtml(formatCurrency(listing.rentMonthly))}<span class="text-xs font-normal text-white/50"> / month</span></p>
        <div class="accommodation-card-facts">
          <span>${listing.vacantRooms === null ? "Vacancy unconfirmed" : `${listing.vacantRooms} rooms available`}</span>
          <span>${escapeHtml(listing.accommodationType.replace(/-/g, " ") || "Type not specified")}</span>
          <span>${directKm.toFixed(1)} km direct</span>
        </div>
        ${listing.source === "hostels" ? '<p class="mt-3 text-xs text-amber-200/80">Legacy listing · availability and verification not confirmed</p>' : ""}
        <div class="mt-4 flex gap-2">
          <button type="button" class="acc-primary flex-1" data-acc-action="details" data-listing-id="${escapeHtml(listing.id)}" data-source="${listing.source}">Details</button>
          <button type="button" class="acc-secondary" data-acc-action="save" data-listing-id="${escapeHtml(listing.id)}" data-source="${listing.source}" aria-label="Save ${escapeHtml(listing.hostelName)}">♡ Save</button>
        </div>
      </div>
    </article>
  `;
}

function bindListingCardActions(root: HTMLElement, visibleListings: AccommodationListing[]): void {
  root.querySelectorAll<HTMLButtonElement>("[data-acc-action='details']").forEach((button) => {
    button.addEventListener("click", () => {
      const listing = visibleListings.find((item) =>
        item.id === button.dataset.listingId && item.source === button.dataset.source
      );
      if (listing) void renderDetailsPage(listing);
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-acc-action='save']").forEach((button) => {
    button.addEventListener("click", async () => {
      const listing = visibleListings.find((item) =>
        item.id === button.dataset.listingId && item.source === button.dataset.source
      );
      if (listing) await toggleSavedListing(listing, button);
    });
  });
}

async function toggleSavedListing(listing: AccommodationListing, button?: HTMLButtonElement): Promise<void> {
  if (!context) return;
  const uid = context.uid;
  const key = `saved:${uid}:${listing.source}:${listing.id}`;
  if (activeSubmissions.has(key)) return;
  activeSubmissions.add(key);
  if (button) button.disabled = true;
  try {
    const savedRef = doc(db, "savedAccommodations", uid, "items", `${listing.source}_${listing.id}`);
    const snapshot = await getDoc(savedRef);
    if (snapshot.exists()) {
      await deleteDoc(savedRef);
      if (button) button.textContent = "♡ Save";
    } else {
      await setDoc(savedRef, {
        listingId: listing.id,
        source: listing.source,
        savedAt: serverTimestamp()
      });
      if (button) button.textContent = "♥ Saved";
    }
  } finally {
    activeSubmissions.delete(key);
    if (button) button.disabled = false;
  }
}

async function renderMapPage(): Promise<void> {
  renderShell("Map of approved accommodation near campus", `
    <div class="accommodation-map-toolbar">
      <p class="m-0 text-xs text-white/55">Select a hostel marker to open its details and request a walking route. Markers remain available if routing is offline.</p>
    </div>
    <div id="accommodationMap" class="accommodation-map" role="application" aria-label="Accommodation map"></div>
    <div id="accommodationMapStatus" class="mt-3 text-sm text-white/60"></div>
    <div class="mt-4 text-center"><button type="button" id="loadMoreMapListings" class="acc-secondary">Load more map listings</button></div>
  `);
  if (!context?.app.querySelector("#accommodationMap")) return;
  mapListings = [];
  mapNewCursor = null;
  mapLegacyCursor = null;
  mapHasMoreNew = true;
  mapHasMoreLegacy = context.universityId === "maseno-university";
  activeMap = L.map("accommodationMap", { zoomControl: true }).setView(
    [CAMPUS_DESTINATIONS[0].lat, CAMPUS_DESTINATIONS[0].lng],
    14
  );
  const street = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19
  }).addTo(activeMap);
  const satellite = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { attribution: "&copy; Esri", maxZoom: 19 }
  );
  L.control.layers({ Street: street, Satellite: satellite }).addTo(activeMap);
  activeMapMarkers = L.layerGroup().addTo(activeMap);
  CAMPUS_DESTINATIONS.forEach((destination) => {
    L.marker([destination.lat, destination.lng])
      .addTo(activeMap as L.Map)
      .bindPopup(escapeHtml(destination.label));
  });
  const drawMapListings = () => {
    activeMapMarkers?.clearLayers();
    mapListings.forEach((listing) => {
    const marker = L.marker([listing.latitude, listing.longitude], {
      icon: L.icon({
        iconUrl: hostelIcon,
        iconSize: [32, 32],
        iconAnchor: [16, 32]
      })
    }).addTo(activeMapMarkers as L.LayerGroup);
    marker.bindPopup(`
      <strong>${escapeHtml(listing.hostelName)}</strong><br>
      ${escapeHtml(formatCurrency(listing.rentMonthly))} / month<br>
      ${escapeHtml(listing.area || listing.address || "Area not provided")}<br>
      <button type="button" data-map-details="${escapeHtml(listing.source)}:${escapeHtml(listing.id)}">View details</button>
    `);
    marker.on("popupopen", () => {
      const detailsButton = document.querySelector<HTMLButtonElement>(
        `[data-map-details="${listing.source}:${CSS.escape(listing.id)}"]`
      );
      detailsButton?.addEventListener("click", () => void renderDetailsPage(listing));
    });
    });
  };
  const loadMoreMapButton = context?.app.querySelector<HTMLButtonElement>("#loadMoreMapListings");
  const loadCurrentBounds = async (append: boolean) => {
    if (!activeMap) return;
    if (isLoadingMapListings) {
      if (!append) mapRefreshPending = true;
      return;
    }
    isLoadingMapListings = true;
    if (!append) {
      mapNewCursor = null;
      mapLegacyCursor = null;
      mapHasMoreNew = true;
      mapHasMoreLegacy = context?.universityId === "maseno-university";
      mapListings = [];
    }
    if (loadMoreMapButton) {
      loadMoreMapButton.disabled = true;
      loadMoreMapButton.textContent = "Loading listings...";
    }
    const bounds = activeMap.getBounds();
    const south = Math.max(-90, bounds.getSouth());
    const north = Math.min(90, bounds.getNorth());
    const west = Math.max(-180, bounds.getWest());
    const east = Math.min(180, bounds.getEast());
    const boundsKey = [south, north, west, east].map((value) => value.toFixed(3)).join(":");
    const tasks: Promise<{
      source: SourceCollection;
      records: AccommodationListing[];
      cursor: QueryDocumentSnapshot<DocumentData> | null;
      hasMore: boolean;
    }>[] = [];
    if (context && mapHasMoreNew && south <= north && west <= east) {
      const constraints: QueryConstraint[] = [
        where("universityId", "==", context.universityId),
        where("moderationStatus", "==", "approved"),
        where("latitude", ">=", south),
        where("latitude", "<=", north),
        where("longitude", ">=", west),
        where("longitude", "<=", east),
        orderBy("latitude"),
        orderBy("longitude"),
        limit(PAGE_SIZE)
      ];
      if (mapNewCursor) constraints.splice(8, 0, startAfter(mapNewCursor));
      const cursorKey = mapNewCursor?.id ?? "first";
      tasks.push(cachedFirestoreRequest(
        `accommodation:map:${context.uid}:${context.universityId}:${boundsKey}:${cursorKey}`,
        () => getDocs(query(collection(db, "accommodations"), ...constraints)),
        20_000
      ).then((snapshot) => ({
        source: "accommodations" as const,
        records: snapshot.docs
          .map((item) => normalizeListing(item.id, item.data(), "accommodations"))
          .filter((item): item is AccommodationListing => item !== null),
        cursor: snapshot.docs.at(-1) ?? null,
        hasMore: snapshot.size === PAGE_SIZE
      })));
    }
    if (context?.universityId === "maseno-university" && mapHasMoreLegacy && south <= north && west <= east) {
      const constraints: QueryConstraint[] = [
        where("lat", ">=", south),
        where("lat", "<=", north),
        where("lng", ">=", west),
        where("lng", "<=", east),
        orderBy("lat"),
        orderBy("lng"),
        limit(PAGE_SIZE)
      ];
      if (mapLegacyCursor) constraints.splice(6, 0, startAfter(mapLegacyCursor));
      const cursorKey = mapLegacyCursor?.id ?? "first";
      tasks.push(cachedFirestoreRequest(
        `accommodation:map-legacy:${context.uid}:${boundsKey}:${cursorKey}`,
        () => getDocs(query(collection(db, "hostels"), ...constraints)),
        20_000
      ).then((snapshot) => ({
        source: "hostels" as const,
        records: snapshot.docs
          .map((item) => normalizeListing(item.id, item.data(), "hostels"))
          .filter((item): item is AccommodationListing => item !== null),
        cursor: snapshot.docs.at(-1) ?? null,
        hasMore: snapshot.size === PAGE_SIZE
      })));
    }
    try {
      const results = await Promise.all(tasks);
      for (const result of results) {
        if (result.source === "accommodations") {
          mapNewCursor = result.cursor;
          mapHasMoreNew = result.hasMore;
        } else {
          mapLegacyCursor = result.cursor;
          mapHasMoreLegacy = result.hasMore;
        }
        mapListings = mergeUniqueListings(mapListings, result.records);
      }
      listings = mergeUniqueListings(listings, mapListings);
      drawMapListings();
      const status = context?.app.querySelector<HTMLElement>("#accommodationMapStatus");
      if (status) status.textContent = `${mapListings.length} listings in the visible map area. Pan or zoom to load another area.`;
      if (loadMoreMapButton) {
        loadMoreMapButton.disabled = !mapHasMoreNew && !mapHasMoreLegacy;
        loadMoreMapButton.textContent = loadMoreMapButton.disabled
          ? "All visible listings loaded"
          : "Load more visible listings";
      }
    } catch (error) {
      console.error("Could not load listings in the visible map area:", error);
      const status = context?.app.querySelector<HTMLElement>("#accommodationMapStatus");
      if (status) status.textContent = "Could not load listings for this map area. Try again.";
      if (loadMoreMapButton) {
        loadMoreMapButton.disabled = false;
        loadMoreMapButton.textContent = "Retry map listings";
      }
    } finally {
      isLoadingMapListings = false;
      if (mapRefreshPending) {
        mapRefreshPending = false;
        void loadCurrentBounds(false);
      }
    }
  };
  activeMap.on("moveend", () => {
    if (mapMoveTimer) window.clearTimeout(mapMoveTimer);
    mapMoveTimer = window.setTimeout(() => {
      mapMoveTimer = 0;
      void loadCurrentBounds(false);
    }, 350);
  });
  if (loadMoreMapButton) {
    loadMoreMapButton.disabled = false;
    loadMoreMapButton.textContent = "Load more visible listings";
    loadMoreMapButton.addEventListener("click", () => void loadCurrentBounds(true));
  }
  void loadCurrentBounds(false);
  window.setTimeout(() => activeMap?.invalidateSize(), 100);
}

async function renderSavedPage(): Promise<void> {
  if (!context) return;
  renderShell("Your saved shortlist", '<div id="savedListingResults" class="accommodation-listing-grid"><p class="text-white/60">Loading saved hostels...</p></div>');
  try {
    const savedSnapshot = await getDocs(query(
      collection(db, "savedAccommodations", context.uid, "items"),
      limit(100)
    ));
    const records = await Promise.all(savedSnapshot.docs.map(async (savedDoc) => {
      const saved = savedDoc.data();
      const source = saved.source === "hostels" ? "hostels" : "accommodations";
      const listingSnapshot = await getDoc(doc(db, source, String(saved.listingId ?? "")));
      return listingSnapshot.exists()
        ? normalizeListing(listingSnapshot.id, listingSnapshot.data(), source)
        : null;
    }));
    const savedListings = records.filter((listing): listing is AccommodationListing => listing !== null);
    listings = mergeUniqueListings(listings, savedListings);
    const results = context.app.querySelector<HTMLElement>("#savedListingResults");
    if (!results) return;
    results.innerHTML = savedListings.length
      ? savedListings.map((listing) => `
          <article class="accommodation-card">
            ${renderListingCard(listing)}
            <button type="button" class="acc-secondary m-4" data-unsave="${escapeHtml(listing.source)}:${escapeHtml(listing.id)}">Remove from saved</button>
          </article>
        `).join("")
      : '<div class="accommodation-empty">You have not saved any hostels yet.</div>';
    bindListingCardActions(results, savedListings);
    results.querySelectorAll<HTMLButtonElement>("[data-unsave]").forEach((button) => {
      button.addEventListener("click", async () => {
        const [source, id] = (button.dataset.unsave ?? "").split(":");
        const listing = savedListings.find((item) => item.source === source && item.id === id);
        if (listing) {
          await toggleSavedListing(listing);
          await renderSavedPage();
        }
      });
    });
  } catch (error) {
    console.error("Could not load saved accommodation:", error);
    const results = context.app.querySelector<HTMLElement>("#savedListingResults");
    if (results) results.innerHTML = '<div class="accommodation-error">Could not load saved hostels. Check your connection and try again.</div>';
  }
}

function mergeUniqueListings(
  existing: AccommodationListing[],
  additions: AccommodationListing[]
): AccommodationListing[] {
  const merged = [...existing];
  const known = new Set(merged.map((listing) => `${listing.source}:${listing.id}`));
  additions.forEach((listing) => {
    const key = `${listing.source}:${listing.id}`;
    if (!known.has(key)) {
      merged.push(listing);
      known.add(key);
    }
  });
  return merged;
}

async function renderMyListingsPage(): Promise<void> {
  if (!context) return;
  renderShell("Listings owned by your account", '<div id="myListings" class="accommodation-listing-grid"><p class="text-white/60">Loading your listings...</p></div>');
  try {
    const [modernSnapshot, legacySnapshot] = await Promise.all([
      getDocs(query(
        collection(db, "accommodations"),
        where("ownerUid", "==", context.uid),
        orderBy("updatedAt", "desc"),
        limit(50)
      )),
      getDocs(query(
        collection(db, "hostels"),
        where("ownerUid", "==", context.uid),
        limit(50)
      ))
    ]);
    const ownListings = [
      ...modernSnapshot.docs.map((item) => normalizeListing(item.id, item.data(), "accommodations")),
      ...legacySnapshot.docs.map((item) => normalizeListing(item.id, item.data(), "hostels"))
    ].filter((listing): listing is AccommodationListing => listing !== null);
    listings = mergeUniqueListings(listings, ownListings);
    const target = context.app.querySelector<HTMLElement>("#myListings");
    if (!target) return;
    target.innerHTML = ownListings.length
      ? ownListings.map((listing) => `
          <article class="accommodation-card">
            ${renderListingCard(listing)}
            <div class="flex flex-wrap gap-2 p-4 pt-0">
              ${listing.source === "accommodations" ? `
                <button type="button" class="acc-secondary" data-edit-listing="${escapeHtml(listing.id)}">Edit listing</button>
                <button type="button" class="acc-secondary" data-toggle-availability="${escapeHtml(listing.id)}" data-availability="${escapeHtml(listing.availabilityStatus)}">
                  ${listing.availabilityStatus === "full" ? "Update vacancy" : "Mark full"}
                </button>
              ` : `
                <button type="button" class="acc-secondary" data-copy-legacy="${escapeHtml(listing.id)}">
                  Create updated listing from this legacy record
                </button>
              `}
            </div>
            <p class="mx-4 mb-4 text-xs text-white/55">
              ${listing.source === "hostels"
                ? "This is an older record. Creating an updated listing preserves the original and submits the new copy for review."
                : `Review status: ${escapeHtml(listing.moderationStatus)} · Verification: ${escapeHtml(listing.verificationStatus)}`}
            </p>
          </article>
        `).join("")
      : '<div class="accommodation-empty">You do not have any listings yet. Use “List a Hostel” to get started.</div>';
    bindListingCardActions(target, ownListings);
    target.querySelectorAll<HTMLButtonElement>("[data-edit-listing]").forEach((button) => {
      button.addEventListener("click", () => {
        const listing = ownListings.find((item) => item.id === button.dataset.editListing);
        if (listing) void renderListingForm(listing);
      });
    });
    target.querySelectorAll<HTMLButtonElement>("[data-copy-legacy]").forEach((button) => {
      button.addEventListener("click", () => {
        const listing = ownListings.find((item) => item.id === button.dataset.copyLegacy);
        if (listing) void renderListingForm(listing);
      });
    });
    target.querySelectorAll<HTMLButtonElement>("[data-toggle-availability]").forEach((button) => {
      button.addEventListener("click", async () => {
        await updateAvailability(button.dataset.toggleAvailability ?? "", button.dataset.availability ?? "");
        await renderMyListingsPage();
      });
    });
  } catch (error) {
    console.error("Could not load owned accommodation listings:", error);
    const target = context.app.querySelector<HTMLElement>("#myListings");
    if (target) target.innerHTML = '<div class="accommodation-error">Could not load your listings. Check your connection and permissions.</div>';
  }
}

async function updateAvailability(listingId: string, currentStatus: string): Promise<void> {
  if (!context || !listingId) return;
  const isFull = currentStatus !== "full";
  let vacantRooms = 0;
  let availableBeds = 0;
  if (!isFull) {
    const vacantValue = window.prompt("How many rooms are currently available?", "1");
    if (vacantValue === null) return;
    vacantRooms = Number(vacantValue);
    if (!Number.isInteger(vacantRooms) || vacantRooms < 1) {
      alert("Enter a whole number greater than zero.");
      return;
    }
    const bedsValue = window.prompt("How many beds are available?", String(vacantRooms));
    if (bedsValue === null) return;
    availableBeds = Number(bedsValue);
    if (!Number.isInteger(availableBeds) || availableBeds < 0) {
      alert("Enter a valid whole number of beds.");
      return;
    }
  }
  try {
    await updateDoc(doc(db, "accommodations", listingId), {
      availabilityStatus: isFull ? "full" : "available",
      vacantRooms,
      availableBeds,
      updatedAt: serverTimestamp(),
      lastConfirmedAt: serverTimestamp()
    });
    invalidateListingCaches();
  } catch (error) {
    console.error("Could not update accommodation availability:", error);
    alert("Availability could not be updated. Check your connection and listing permissions.");
  }
}

async function renderDetailsPage(listing: AccommodationListing): Promise<void> {
  selectedListing = listing;
  currentPage = "find";
  const cover = listing.coverPhotoUrl || listing.media.find((item) => item.type === "image")?.url || DEFAULT_COVER;
  const destination = getDestination(listing.nearestDestinationId);
  renderShell(listing.hostelName, `
    <article class="accommodation-detail">
      <div class="accommodation-detail-hero">
        <img src="${escapeHtml(cover)}" alt="${escapeHtml(listing.hostelName)}" onerror="this.src='${escapeHtml(DEFAULT_COVER)}'">
        <div>
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="m-0 text-3xl font-bold text-white">${escapeHtml(listing.hostelName)}</h2>
            ${listing.verificationStatus === "verified" ? '<span class="accommodation-badge verified">Verified property</span>' : '<span class="accommodation-badge unverified">Not verified</span>'}
          </div>
          <p class="mt-2 text-white/65">${escapeHtml(listing.area || listing.address || "Location not provided")}</p>
          <p class="text-2xl font-bold text-purple-200">${escapeHtml(formatCurrency(listing.rentMonthly))}<span class="text-sm font-normal text-white/55"> per month</span></p>
          <p class="text-sm text-white/55">Deposit: ${escapeHtml(formatCurrency(listing.depositAmount))}</p>
          ${listing.source === "hostels" ? '<p class="text-sm text-amber-200">Legacy record: availability, owner details and verification have not been confirmed.</p>' : ""}
          <div class="flex flex-wrap gap-2">
            <button type="button" class="acc-secondary" data-detail-save>♡ Save hostel</button>
            ${listing.ownerUid && listing.ownerUid !== context?.uid ? '<button type="button" class="acc-primary" data-detail-request>Request a viewing</button>' : ""}
            ${listing.source === "accommodations" ? '<button type="button" class="acc-secondary" data-detail-report>Report listing</button>' : ""}
          </div>
        </div>
      </div>
      <div class="grid gap-5 lg:grid-cols-2">
        <section class="accommodation-detail-panel">
          <h3>About this place</h3>
          <p>${escapeHtml(listing.description || "No description provided.")}</p>
          <dl class="accommodation-detail-facts">
            <dt>Accommodation</dt><dd>${escapeHtml(listing.accommodationType.replace(/-/g, " ") || "Not specified")}${listing.selfContained ? " · Self-contained" : ""}</dd>
            <dt>Vacancy</dt><dd>${listing.vacantRooms === null ? "Not confirmed" : `${listing.vacantRooms} rooms`} · ${listing.availableBeds === null ? "Beds not confirmed" : `${listing.availableBeds} beds`}</dd>
            <dt>Roommate</dt><dd>${listing.roommateRequired ? `Required${listing.roommateArrangement ? ` · ${escapeHtml(listing.roommateArrangement)}` : ""}` : "Not required"}</dd>
            <dt>Semester rent</dt><dd>${escapeHtml(formatCurrency(listing.rentSemester))}</dd>
            <dt>Available from</dt><dd>${escapeHtml(formatDate(listing.availableFrom))}</dd>
            <dt>Last confirmed</dt><dd>${escapeHtml(formatDate(listing.lastConfirmedAt))}</dd>
          </dl>
        </section>
        <section class="accommodation-detail-panel">
          <h3>Facilities and charges</h3>
          <ul class="accommodation-facility-list">
            ${[
              listing.includesWater ? "Water included in rent" : "Water charged separately or unspecified",
              listing.includesElectricity ? "Electricity included in rent" : "Electricity charged separately or unspecified",
              listing.waterAvailable ? "Water available" : "Water availability not confirmed",
              listing.water24h ? "24-hour water" : "",
              listing.wifi ? "Wi-Fi" : "",
              listing.security ? `Security: ${listing.security}` : "",
              listing.furnished ? "Furnished" : "",
              listing.parking ? "Parking" : "",
              listing.laundry ? "Laundry" : "",
              ...listing.amenities,
              ...listing.additionalCharges.map((charge) => `Additional charge: ${charge}`)
            ].filter(Boolean).map((item) => `<li>${escapeHtml(item)}</li>`).join("") || "<li>No facilities listed.</li>"}
          </ul>
          <p class="text-sm text-white/60">${listing.totalRooms === null ? "Total rooms not provided." : `${listing.totalRooms} total rooms`}${listing.availableSharedSpaces === null ? "" : ` · ${listing.availableSharedSpaces} shared spaces available`}</p>
        </section>
      </div>
      <section class="accommodation-detail-panel mt-5">
        <h3>Photos and video tour</h3>
        <div class="accommodation-gallery">
          ${listing.media.filter((item) => item.type === "image").map((item) => `
            <figure><img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.caption || listing.hostelName)}" loading="lazy"><figcaption>${escapeHtml(item.caption)}</figcaption></figure>
          `).join("") || "<p class='text-white/55'>No photos added.</p>"}
        </div>
        ${listing.videoTour?.url ? `<video controls preload="none" class="mt-4 max-h-80 w-full rounded-xl" src="${escapeHtml(listing.videoTour.url)}">${escapeHtml(listing.videoTour.caption)}</video>` : ""}
      </section>
      <section class="accommodation-detail-panel mt-5">
        <div class="flex flex-wrap items-end justify-between gap-3">
          <div><h3 class="mb-1">Map and walking route</h3><p class="m-0 text-sm text-white/55">Direct distance is approximate. Walking distance/time appears only when a route provider returns a real route.</p></div>
          <label>Campus destination
            <select id="detailDestination">${CAMPUS_DESTINATIONS.map((item) => `<option value="${item.id}" ${item.id === destination.id ? "selected" : ""}>${escapeHtml(item.label)}</option>`).join("")}</select>
          </label>
        </div>
        <p id="directDistanceLabel" class="mt-3 text-sm text-white/70">Straight-line distance: ${(straightLineDistanceMeters(listing, destination) / 1000).toFixed(2)} km</p>
        <button type="button" class="acc-secondary" data-calculate-route>Calculate walking route</button>
        <p id="routeDetailsStatus" class="mt-3 text-sm text-white/70" role="status">No walking route has been requested.</p>
        <div id="detailAccommodationMap" class="accommodation-map accommodation-detail-map mt-4"></div>
      </section>
      <section id="viewingRequestPanel" class="accommodation-detail-panel mt-5 hidden"></section>
      <section id="reportPanel" class="accommodation-detail-panel mt-5 hidden"></section>
      <section class="accommodation-detail-panel mt-5">
        <h3>Contact</h3>
        ${listing.contactName ? `<p>${escapeHtml(listing.contactName)}${listing.contactMethod ? ` · ${escapeHtml(listing.contactMethod)}` : ""}</p>` : '<p class="text-white/60">No caretaker contact was provided.</p>'}
        ${listing.contactPhone ? `<a class="acc-contact-link" href="tel:${escapeHtml(listing.contactPhone.replace(/[^\d+]/g, ""))}">${escapeHtml(listing.contactPhone)}</a>` : ""}
      </section>
    </article>
  `);
  context?.app.querySelector<HTMLButtonElement>("[data-detail-save]")?.addEventListener("click", async (event) => {
    await toggleSavedListing(listing, event.currentTarget as HTMLButtonElement);
  });
  context?.app.querySelector("[data-detail-request]")?.addEventListener("click", renderViewingRequestForm);
  context?.app.querySelector("[data-detail-report]")?.addEventListener("click", renderReportForm);
  context?.app.querySelector("[data-calculate-route]")?.addEventListener("click", async () => {
    const destinationId = context?.app.querySelector<HTMLSelectElement>("#detailDestination")?.value ?? "maseno-main";
    await displayWalkingRoute(listing, getDestination(destinationId), "routeDetailsStatus");
  });
  context?.app.querySelector<HTMLSelectElement>("#detailDestination")?.addEventListener("change", (event) => {
    const destinationId = (event.currentTarget as HTMLSelectElement).value;
    const nextDestination = getDestination(destinationId);
    activeRouteLine?.remove();
    activeRouteLine = null;
    const directDistance = context?.app.querySelector<HTMLElement>("#directDistanceLabel");
    if (directDistance) {
      directDistance.textContent = `Straight-line distance: ${(straightLineDistanceMeters(listing, nextDestination) / 1000).toFixed(2)} km`;
    }
    const routeStatus = context?.app.querySelector<HTMLElement>("#routeDetailsStatus");
    if (routeStatus) routeStatus.textContent = "Calculating a walking route to this destination...";
    mountDetailMap(listing, destinationId);
    void displayWalkingRoute(listing, nextDestination, "routeDetailsStatus");
  });
  mountDetailMap(listing);
}

async function renderListingForm(existing?: AccommodationListing): Promise<void> {
  if (!context) return;
  const isEditing = existing?.source === "accommodations";
  const prefill = existing;
  const currentMedia = [...(existing?.media ?? [])];
  const currentVideo = existing?.videoTour ?? null;
  const universityLabel = context.universityId === "maseno-university" ? "Maseno University" : context.universityId;
  renderShell(isEditing ? "Edit listing" : "Create a hostel listing", `
    <form id="accommodationListingForm" class="accommodation-form">
      <div class="accommodation-form-section">
        <h2>Listing details</h2>
        <div class="accommodation-form-grid">
          <label>Hostel name<input name="hostelName" required maxlength="120" value="${escapeHtml(prefill?.hostelName)}"></label>
          <label>Area / neighbourhood<input name="area" required maxlength="120" value="${escapeHtml(prefill?.area)}" placeholder="e.g. near the campus gate"></label>
          <label class="col-span-full">Full address or directions<input name="address" maxlength="240" value="${escapeHtml(prefill?.address)}"></label>
          <label class="col-span-full">Description<textarea name="description" rows="4" maxlength="3000">${escapeHtml(prefill?.description)}</textarea></label>
          <label>University<input name="universityId" readonly value="${escapeHtml(universityLabel)}"></label>
          <label>Campus ID<input name="campusId" maxlength="100" value="${escapeHtml(prefill?.campusId ?? context.campusId ?? "")}" placeholder="Optional"></label>
          <label>Accommodation type
            <select name="accommodationType" required>
              ${[
                ["bedsitter", "Bedsitter"],
                ["single", "Single room"],
                ["double", "Double room"],
                ["one-bedroom", "One-bedroom"],
                ["two-bedroom", "Two-bedroom"],
                ["shared", "Shared room"]
              ].map(([value, label]) => `<option value="${value}" ${prefill?.accommodationType === value ? "selected" : ""}>${label}</option>`).join("")}
            </select>
          </label>
          <label>Available from<input name="availableFrom" type="date" value="${escapeHtml(timestampToDateInput(prefill?.availableFrom))}"></label>
        </div>
      </div>

      <div class="accommodation-form-section">
        <h2>Location</h2>
        <p class="text-sm text-white/55">Set the pin on the map or enter coordinates. Exact coordinates are used for routing.</p>
        <div class="accommodation-form-grid">
          <label>Latitude<input name="latitude" type="number" step="any" min="-90" max="90" required value="${escapeHtml(prefill?.latitude)}"></label>
          <label>Longitude<input name="longitude" type="number" step="any" min="-180" max="180" required value="${escapeHtml(prefill?.longitude)}"></label>
          <label>Nearest campus destination
            <select name="nearestDestinationId">
              ${CAMPUS_DESTINATIONS.map((destination) => `<option value="${destination.id}" ${prefill?.nearestDestinationId === destination.id ? "selected" : ""}>${escapeHtml(destination.label)}</option>`).join("")}
            </select>
          </label>
        </div>
        <div id="listingLocationMap" class="accommodation-map accommodation-form-map mt-4" aria-label="Set hostel location on map"></div>
        <p class="text-xs text-white/50">Tap or click the map to set the listing pin.</p>
      </div>

      <div class="accommodation-form-section">
        <h2>Pricing and availability</h2>
        <div class="accommodation-form-grid">
          <label>Monthly rent (KES)<input name="rentMonthly" type="number" min="0" step="1" required value="${escapeHtml(prefill?.rentMonthly)}"></label>
          <label>Semester rent (KES, optional)<input name="rentSemester" type="number" min="0" step="1" value="${escapeHtml(prefill?.rentSemester)}"></label>
          <label>Deposit amount (KES)<input name="depositAmount" type="number" min="0" step="1" value="${escapeHtml(prefill?.depositAmount)}"></label>
          <label>Total rooms<input name="totalRooms" type="number" min="0" step="1" value="${escapeHtml(prefill?.totalRooms)}"></label>
          <label>Vacant rooms<input name="vacantRooms" type="number" min="0" step="1" value="${escapeHtml(prefill?.vacantRooms)}"></label>
          <label>Available beds<input name="availableBeds" type="number" min="0" step="1" value="${escapeHtml(prefill?.availableBeds)}"></label>
          <label>Shared spaces available<input name="availableSharedSpaces" type="number" min="0" step="1" value="${escapeHtml(prefill?.availableSharedSpaces)}"></label>
          <label>Additional charges<textarea name="additionalCharges" rows="2" maxlength="600" placeholder="Electricity, water, service fees">${escapeHtml(prefill?.additionalCharges.join(", "))}</textarea></label>
        </div>
        <div class="accommodation-checkbox-grid">
          ${checkboxField("selfContained", "Self-contained", prefill?.selfContained)}
          ${checkboxField("includesWater", "Water included in rent", prefill?.includesWater)}
          ${checkboxField("includesElectricity", "Electricity included in rent", prefill?.includesElectricity)}
          ${checkboxField("waterAvailable", "Water available", prefill?.waterAvailable)}
          ${checkboxField("water24h", "24-hour water", prefill?.water24h)}
          ${checkboxField("wifi", "Wi-Fi", prefill?.wifi)}
          ${checkboxField("furnished", "Furnished", prefill?.furnished)}
          ${checkboxField("parking", "Parking", prefill?.parking)}
          ${checkboxField("laundry", "Laundry", prefill?.laundry)}
          ${checkboxField("roommateRequired", "Roommate required", prefill?.roommateRequired)}
        </div>
        <div class="accommodation-form-grid mt-4">
          <label>Roommate arrangement<input name="roommateArrangement" maxlength="200" value="${escapeHtml(prefill?.roommateArrangement)}" placeholder="Optional preference"></label>
          <label>Security arrangements<input name="security" maxlength="300" value="${escapeHtml(prefill?.security)}" placeholder="Describe security measures"></label>
          <label class="col-span-full">Amenities (comma separated)<input name="amenities" maxlength="800" value="${escapeHtml(prefill?.amenities.join(", "))}"></label>
        </div>
      </div>

      <div class="accommodation-form-section">
        <h2>Contact</h2>
        <div class="accommodation-form-grid">
          <label>Landlord / caretaker name<input name="contactName" required maxlength="100" value="${escapeHtml(prefill?.contactName)}"></label>
          <label>Phone number<input name="contactPhone" required maxlength="40" type="tel" value="${escapeHtml(prefill?.contactPhone)}"></label>
          <label>Preferred contact method
            <select name="contactMethod">
              <option value="phone" ${prefill?.contactMethod === "phone" ? "selected" : ""}>Phone</option>
              <option value="whatsapp" ${prefill?.contactMethod === "whatsapp" ? "selected" : ""}>WhatsApp</option>
            </select>
          </label>
        </div>
      </div>

      <div class="accommodation-form-section">
        <h2>Photos and video tour</h2>
        <p class="text-sm text-white/55">Photos are compressed in your browser and uploaded directly to Cloudinary. Firestore stores only delivery URLs and public IDs.</p>
        <div id="existingMedia" class="accommodation-gallery">
          ${currentMedia.map((media, index) => `
            <figure>
              <img src="${escapeHtml(media.url)}" alt="${escapeHtml(media.caption)}">
              <figcaption>${escapeHtml(media.caption || media.type)}</figcaption>
              <button type="button" class="acc-secondary" data-remove-media="${index}">Remove from listing</button>
            </figure>
          `).join("")}
          ${currentVideo ? `<figure><video controls preload="none" src="${escapeHtml(currentVideo.url)}"></video><figcaption>${escapeHtml(currentVideo.caption || "Video tour")}</figcaption><button type="button" class="acc-secondary" data-remove-video>Remove from listing</button></figure>` : ""}
        </div>
        <label>Photographs (up to ${MAX_PHOTOS})
          <input name="photos" type="file" accept="image/jpeg,image/png,image/webp" multiple>
        </label>
        <label>Optional video tour (up to 30 seconds)
          <input name="videoTourFile" type="file" accept="video/mp4,video/webm,video/quicktime">
        </label>
        <label>Photo/video caption<input name="mediaCaption" maxlength="120" placeholder="Optional caption for new uploads"></label>
        ${CLOUDINARY_CLOUD_NAME && CLOUDINARY_IMAGE_PRESET
          ? '<p class="text-xs text-emerald-200">Cloudinary image uploads are configured.</p>'
          : '<p class="text-xs text-amber-200">Media upload is not configured. Add the public Cloudinary cloud name and restricted unsigned image preset to the Vite environment; listings without media can still be saved.</p>'}
        <p class="text-xs text-white/50">Removing media from this listing removes its Firestore reference. Cloudinary asset deletion needs a trusted signed backend and is intentionally not attempted from the browser.</p>
      </div>
      <p class="text-xs text-white/50">New listings and listing edits enter pending review. Only an authorized administrator can approve a listing or mark a property verified.</p>
      <div class="flex flex-wrap gap-3">
        <button type="submit" class="acc-primary">${isEditing ? "Save changes for review" : "Submit listing for review"}</button>
        <button type="button" class="acc-secondary" data-acc-page="listings">Cancel</button>
      </div>
      <p id="listingFormStatus" class="mt-4 text-sm" role="status"></p>
    </form>
  `);

  const form = context.app.querySelector<HTMLFormElement>("#accommodationListingForm");
  if (!form) return;
  const mutableMedia = currentMedia;
  form.querySelectorAll<HTMLButtonElement>("[data-remove-media]").forEach((button) => {
    button.addEventListener("click", () => {
      const index = Number(button.dataset.removeMedia);
      if (Number.isInteger(index)) {
        mutableMedia.splice(index, 1);
        void renderListingForm(isEditing ? { ...existing, media: mutableMedia } as AccommodationListing : existing);
      }
    });
  });
  form.querySelector("[data-remove-video]")?.addEventListener("click", () => {
    if (existing) void renderListingForm({ ...existing, videoTour: null });
  });
  const locationMap = L.map("listingLocationMap").setView(
    [prefill?.latitude ?? CAMPUS_DESTINATIONS[0].lat, prefill?.longitude ?? CAMPUS_DESTINATIONS[0].lng],
    15
  );
  activeMap = locationMap;
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19
  }).addTo(locationMap);
  let locationMarker: L.Marker | null = null;
  if (prefill) {
    locationMarker = L.marker([prefill.latitude, prefill.longitude]).addTo(locationMap);
  }
  locationMap.on("click", (event: L.LeafletMouseEvent) => {
    if (locationMarker) locationMarker.setLatLng(event.latlng);
    else locationMarker = L.marker(event.latlng).addTo(locationMap);
    (form.elements.namedItem("latitude") as HTMLInputElement).value = String(event.latlng.lat.toFixed(7));
    (form.elements.namedItem("longitude") as HTMLInputElement).value = String(event.latlng.lng.toFixed(7));
  });
  window.setTimeout(() => locationMap.invalidateSize(), 100);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    await saveListing(form, existing, mutableMedia, currentVideo);
  });
  form.querySelectorAll<HTMLButtonElement>("[data-acc-page]").forEach((button) => {
    button.addEventListener("click", () => void openPage(button.dataset.accPage as PageKey));
  });
}

function checkboxField(name: string, label: string, checked = false): string {
  return `<label class="accommodation-check"><input name="${name}" type="checkbox" ${checked ? "checked" : ""}>${escapeHtml(label)}</label>`;
}

function timestampToDateInput(value: unknown): string {
  const date = value instanceof Timestamp ? value.toDate() : value instanceof Date ? value : null;
  if (!date) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function readFormNumber(form: HTMLFormElement, name: string, fallback: number | null): number | null {
  const raw = String(new FormData(form).get(name) ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function isChecked(form: HTMLFormElement, name: string): boolean {
  return (form.elements.namedItem(name) as HTMLInputElement | null)?.checked === true;
}

async function saveListing(
  form: HTMLFormElement,
  existing: AccommodationListing | undefined,
  media: MediaItem[],
  existingVideo: MediaItem | null
): Promise<void> {
  if (!context || auth.currentUser?.uid !== context.uid) {
    renderListingFormStatus("Your sign-in session changed. Sign in again before saving.", true);
    return;
  }
  const status = context.app.querySelector<HTMLElement>("#listingFormStatus");
  const values = new FormData(form);
  const hostelName = String(values.get("hostelName") ?? "").trim();
  const area = String(values.get("area") ?? "").trim();
  const contactName = String(values.get("contactName") ?? "").trim();
  const contactPhone = String(values.get("contactPhone") ?? "").trim();
  const latitude = Number(values.get("latitude"));
  const longitude = Number(values.get("longitude"));
  const rentMonthly = Number(values.get("rentMonthly"));
  const numericFields = ["totalRooms", "vacantRooms", "availableBeds", "availableSharedSpaces"];
  const counts = Object.fromEntries(numericFields.map((name) => [name, readFormNumber(form, name, null)]));
  const photosInput = form.elements.namedItem("photos") as HTMLInputElement;
  const videoInput = form.elements.namedItem("videoTourFile") as HTMLInputElement;
  const newPhotos = Array.from(photosInput.files ?? []);
  const newVideo = videoInput.files?.[0] ?? null;

  if (!hostelName || !area || !contactName || !contactPhone) {
    renderListingFormStatus("Complete the hostel name, area and contact fields.", true);
    return;
  }
  if (
    !Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
  ) {
    renderListingFormStatus("Set a valid map location or enter valid latitude and longitude.", true);
    return;
  }
  if (!Number.isFinite(rentMonthly) || rentMonthly < 0) {
    renderListingFormStatus("Enter a valid monthly rent.", true);
    return;
  }
  for (const [field, value] of Object.entries(counts)) {
    if (value !== null && (!Number.isInteger(value) || value < 0)) {
      renderListingFormStatus(`Enter a whole number for ${field}.`, true);
      return;
    }
  }
  if (newPhotos.length + media.filter((item) => item.type === "image").length > MAX_PHOTOS) {
    renderListingFormStatus(`A listing can have at most ${MAX_PHOTOS} photographs.`, true);
    return;
  }
  if (newPhotos.length && (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_IMAGE_PRESET)) {
    renderListingFormStatus("Configure Cloudinary image uploads before selecting photographs.", true);
    return;
  }
  if (newVideo && (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_VIDEO_PRESET)) {
    renderListingFormStatus("Configure the Cloudinary video upload preset before selecting a video.", true);
    return;
  }
  for (const photo of newPhotos) {
    if (!["image/jpeg", "image/png", "image/webp"].includes(photo.type) || photo.size > MAX_IMAGE_BYTES) {
      renderListingFormStatus("Each photograph must be JPEG, PNG or WebP and no larger than 5 MB.", true);
      return;
    }
  }
  if (
    newVideo
    && (!["video/mp4", "video/webm", "video/quicktime"].includes(newVideo.type)
      || newVideo.size > MAX_VIDEO_BYTES)
  ) {
    renderListingFormStatus("The video must be MP4, WebM or QuickTime and no larger than 50 MB.", true);
    return;
  }
  if (newVideo) {
    try {
      const duration = await readVideoDuration(newVideo);
      if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_VIDEO_SECONDS) {
        renderListingFormStatus("The video tour must be 30 seconds or shorter.", true);
        return;
      }
    } catch (error) {
      console.error("Could not inspect selected video:", error);
      renderListingFormStatus("Could not verify the selected video duration.", true);
      return;
    }
  }

  const existingMedia = media.filter((item) => item.type === "image");
  const data = {
    hostelName,
    description: String(values.get("description") ?? "").trim(),
    universityId: context.universityId,
    campusId: String(values.get("campusId") ?? "").trim() || context.campusId,
    area,
    address: String(values.get("address") ?? "").trim(),
    latitude,
    longitude,
    nearestDestinationId: String(values.get("nearestDestinationId") ?? "maseno-main"),
    rentMonthly,
    rentSemester: readFormNumber(form, "rentSemester", null),
    depositAmount: readFormNumber(form, "depositAmount", 0) ?? 0,
    accommodationType: String(values.get("accommodationType") ?? "bedsitter"),
    selfContained: isChecked(form, "selfContained"),
    totalRooms: counts.totalRooms,
    vacantRooms: counts.vacantRooms ?? 0,
    availableBeds: counts.availableBeds ?? 0,
    availableSharedSpaces: counts.availableSharedSpaces ?? 0,
    availabilityStatus: (counts.vacantRooms ?? 0) > 0 ? "available" : "full",
    roommateRequired: isChecked(form, "roommateRequired"),
    roommateArrangement: String(values.get("roommateArrangement") ?? "").trim(),
    contactName,
    contactPhone,
    contactMethod: String(values.get("contactMethod") ?? "phone"),
    includesWater: isChecked(form, "includesWater"),
    includesElectricity: isChecked(form, "includesElectricity"),
    waterAvailable: isChecked(form, "waterAvailable"),
    water24h: isChecked(form, "water24h"),
    wifi: isChecked(form, "wifi"),
    security: String(values.get("security") ?? "").trim(),
    furnished: isChecked(form, "furnished"),
    parking: isChecked(form, "parking"),
    laundry: isChecked(form, "laundry"),
    amenities: String(values.get("amenities") ?? "").split(",").map((item) => item.trim()).filter(Boolean).slice(0, 20),
    additionalCharges: String(values.get("additionalCharges") ?? "").split(",").map((item) => item.trim()).filter(Boolean).slice(0, 20),
    media: existingMedia,
    coverPhotoUrl: existingMedia[0]?.url ?? "",
    videoTour: existingVideo,
    verificationStatus: existing?.verificationStatus === "verified" ? "verified" : "unverified",
    verifiedBy: existing?.verifiedBy ?? null,
    verifiedAt: existing?.verifiedAt ?? null,
    moderationStatus: "pending",
    lastConfirmedAt: serverTimestamp(),
    availableFrom: values.get("availableFrom")
      ? Timestamp.fromDate(new Date(`${String(values.get("availableFrom"))}T00:00:00`))
      : null,
    updatedAt: serverTimestamp()
  };

  try {
    renderListingFormStatus("Saving listing...");
    let listingRef;
    if (existing?.source === "accommodations") {
      listingRef = doc(db, "accommodations", existing.id);
      await updateDoc(listingRef, data);
    } else {
      listingRef = doc(collection(db, "accommodations"));
      await setDoc(listingRef, {
        ...data,
        hostelId: listingRef.id,
        ownerUid: context.uid,
        createdAt: serverTimestamp()
      });
    }
    invalidateListingCaches();
    const caption = String(values.get("mediaCaption") ?? "").trim();
    for (const photo of newPhotos) {
      const compressed = await compressImage(photo);
      const uploaded = await uploadToCloudinary(compressed, "image");
      const mediaItem: MediaItem = { type: "image", url: uploaded.url, publicId: uploaded.publicId, caption };
      await updateDoc(listingRef, {
        media: arrayUnion(mediaItem),
        coverPhotoUrl: existingMedia.length === 0 ? uploaded.url : data.coverPhotoUrl,
        updatedAt: serverTimestamp()
      });
      invalidateListingCaches();
      existingMedia.push(mediaItem);
    }
    if (newVideo) {
      const uploaded = await uploadToCloudinary(newVideo, "video");
      const videoTour: MediaItem = {
        type: "video",
        url: uploaded.url,
        publicId: uploaded.publicId,
        caption
      };
      await updateDoc(listingRef, { videoTour, updatedAt: serverTimestamp() });
      invalidateListingCaches();
    }
    renderListingFormStatus("Listing saved and submitted for administrator review.", false);
    await openPage("listings");
  } catch (error) {
    console.error("Could not save accommodation listing:", error);
    if (status) {
      status.textContent = error instanceof Error
        ? error.message
        : "The listing could not be saved. Check your connection and permissions.";
      status.className = "mt-4 text-sm text-rose-300";
    }
  }
}

function renderListingFormStatus(message: string, isError = false): void {
  const status = context?.app.querySelector<HTMLElement>("#listingFormStatus");
  if (!status) return;
  status.textContent = message;
  status.className = `mt-4 text-sm ${isError ? "text-rose-300" : "text-emerald-200"}`;
}

function readVideoDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(file);
    video.preload = "metadata";
    video.onloadedmetadata = () => {
      URL.revokeObjectURL(url);
      resolve(video.duration);
    };
    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Video metadata could not be read."));
    };
    video.src = url;
  });
}

async function compressImage(file: File): Promise<File> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const canvasContext = canvas.getContext("2d");
  if (!canvasContext) throw new Error("Image compression is unavailable in this browser.");
  canvasContext.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.82));
  if (!blob) throw new Error("Could not compress the selected photograph.");
  return new File([blob], `${file.name.replace(/\.[^.]+$/, "")}.webp`, { type: "image/webp" });
}

async function uploadToCloudinary(file: File, type: "image" | "video"): Promise<{ url: string; publicId: string }> {
  if (!CLOUDINARY_CLOUD_NAME) throw new Error("Cloudinary cloud name is not configured.");
  const preset = type === "image" ? CLOUDINARY_IMAGE_PRESET : CLOUDINARY_VIDEO_PRESET;
  if (!preset) throw new Error(`Cloudinary ${type} upload preset is not configured.`);
  const allowedTypes = type === "image"
    ? ["image/webp", "image/jpeg", "image/png"]
    : ["video/mp4", "video/webm", "video/quicktime"];
  const maxBytes = type === "image" ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
  if (!allowedTypes.includes(file.type) || file.size > maxBytes) {
    throw new Error(`Cloudinary ${type} uploads must use an allowed format and stay within the configured size limit.`);
  }
  const formData = new FormData();
  formData.append("file", file);
  formData.append("upload_preset", preset);
  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(CLOUDINARY_CLOUD_NAME)}/${type}/upload`,
    { method: "POST", body: formData }
  );
  const payload = await response.json() as { secure_url?: unknown; public_id?: unknown; error?: { message?: unknown } };
  if (!response.ok || typeof payload.secure_url !== "string" || typeof payload.public_id !== "string") {
    const message = typeof payload.error?.message === "string" ? payload.error.message : `Cloudinary returned HTTP ${response.status}.`;
    throw new Error(`Media upload failed: ${message}`);
  }
  let mediaUrl: URL;
  try {
    mediaUrl = new URL(payload.secure_url);
  } catch {
    throw new Error("Cloudinary returned an invalid secure media URL.");
  }
  if (mediaUrl.protocol !== "https:" || mediaUrl.hostname !== "res.cloudinary.com") {
    throw new Error("Cloudinary returned a media URL outside its secure delivery domain.");
  }
  return { url: mediaUrl.toString(), publicId: payload.public_id };
}

function renderViewingRequestForm(): void {
  const listing = selectedListing;
  const panel = context?.app.querySelector<HTMLElement>("#viewingRequestPanel");
  if (!listing || !panel) return;
  if (!listing.ownerUid) {
    panel.classList.remove("hidden");
    panel.innerHTML = '<p class="text-amber-200">This legacy listing has no owner contact record for in-app viewing requests.</p>';
    return;
  }
  panel.classList.remove("hidden");
  panel.innerHTML = `
    <h3>Request a viewing</h3>
    <form id="viewingRequestForm" class="accommodation-form-grid">
      <label>Date and time<input name="requestedFor" type="datetime-local" required></label>
      <label class="col-span-full">Message (optional)<textarea name="message" rows="3" maxlength="1000" placeholder="Share a question or preferred details"></textarea></label>
      <button type="submit" class="acc-primary">Send viewing request</button>
      <p id="viewingRequestStatus" class="col-span-full text-sm" role="status"></p>
    </form>
  `;
  const dateInput = panel.querySelector<HTMLInputElement>("[name='requestedFor']");
  if (dateInput) {
    const min = new Date(Date.now() + 60 * 60 * 1000);
    dateInput.min = `${min.getFullYear()}-${String(min.getMonth() + 1).padStart(2, "0")}-${String(min.getDate()).padStart(2, "0")}T${String(min.getHours()).padStart(2, "0")}:${String(min.getMinutes()).padStart(2, "0")}`;
  }
  panel.querySelector<HTMLFormElement>("#viewingRequestForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const requestedFor = new Date(String(new FormData(form).get("requestedFor") ?? ""));
    const status = panel.querySelector<HTMLElement>("#viewingRequestStatus");
    if (!context || !listing.ownerUid || !Number.isFinite(requestedFor.getTime()) || requestedFor.getTime() <= Date.now()) {
      if (status) {
        status.textContent = "Choose a future viewing date and time.";
        status.className = "col-span-full text-sm text-rose-300";
      }
      return;
    }
    const requestKey = `viewing:${context.uid}:${listing.source}:${listing.id}`;
    if (activeSubmissions.has(requestKey)) return;
    activeSubmissions.add(requestKey);
    const submitButton = form.querySelector<HTMLButtonElement>("[type='submit']");
    if (submitButton) submitButton.disabled = true;
    try {
      const requestRef = doc(db, "viewingRequests", `${context.uid}_${listing.source}_${listing.id}`);
      const requestedForValue = Timestamp.fromDate(requestedFor);
      const message = String(new FormData(form).get("message") ?? "").trim();
      await runTransaction(db, async (transaction) => {
        const existing = await transaction.get(requestRef);
        const now = serverTimestamp();
        if (!existing.exists()) {
          transaction.set(requestRef, {
            listingId: listing.id,
            listingSource: listing.source,
            listingName: listing.hostelName,
            requesterUid: context?.uid,
            ownerUid: listing.ownerUid,
            requestedFor: requestedForValue,
            message,
            status: "pending",
            suggestedFor: null,
            responseMessage: "",
            createdAt: now,
            updatedAt: now,
            respondedAt: null
          });
          return;
        }
        if (existing.data().status === "pending") {
          throw new Error("You already have a pending viewing request for this hostel.");
        }
        transaction.update(requestRef, {
          requestedFor: requestedForValue,
          message,
          status: "pending",
          suggestedFor: null,
          responseMessage: "",
          createdAt: now,
          updatedAt: now,
          respondedAt: null
        });
      });
      form.reset();
      if (status) {
        status.textContent = "Your viewing request has been sent.";
        status.className = "col-span-full text-sm text-emerald-200";
      }
    } catch (error) {
      console.error("Could not submit viewing request:", error);
      if (status) {
        status.textContent = error instanceof Error && error.message.includes("already have")
          ? error.message
          : "The viewing request could not be sent. Check your connection and try again.";
        status.className = "col-span-full text-sm text-rose-300";
      }
    } finally {
      activeSubmissions.delete(requestKey);
      if (submitButton) submitButton.disabled = false;
    }
  });
}

function renderReportForm(): void {
  const listing = selectedListing;
  const panel = context?.app.querySelector<HTMLElement>("#reportPanel");
  if (!listing || listing.source !== "accommodations" || !panel) return;
  panel.classList.remove("hidden");
  panel.innerHTML = `
    <h3>Report listing</h3>
    <form id="accommodationReportForm" class="accommodation-form-grid">
      <label>Reason
        <select name="reason">
          <option value="unavailable">No longer available</option>
          <option value="misleading">Misleading information</option>
          <option value="safety">Safety concern</option>
          <option value="other">Other</option>
        </select>
      </label>
      <label class="col-span-full">Details<textarea name="details" maxlength="1000" rows="3" required></textarea></label>
      <button type="submit" class="acc-primary">Submit report</button>
      <p id="accommodationReportStatus" class="col-span-full text-sm" role="status"></p>
    </form>
  `;
  panel.querySelector<HTMLFormElement>("#accommodationReportForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!context) return;
    const form = event.currentTarget as HTMLFormElement;
    const values = new FormData(form);
    const reportId = `${context.uid}_${listing.id}`;
    const reportRef = doc(db, "accommodationReports", reportId);
    const status = panel.querySelector<HTMLElement>("#accommodationReportStatus");
    const submitButton = form.querySelector<HTMLButtonElement>("[type='submit']");
    const reportKey = `report:${reportId}`;
    if (activeSubmissions.has(reportKey)) return;
    activeSubmissions.add(reportKey);
    if (submitButton) submitButton.disabled = true;
    try {
      await setDoc(reportRef, {
        listingId: listing.id,
        listingSource: listing.source,
        reporterUid: context.uid,
        reason: String(values.get("reason") ?? "other"),
        details: String(values.get("details") ?? "").trim(),
        status: "open",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      form.reset();
      if (status) {
        status.textContent = "Thank you. Your report has been sent for review.";
        status.className = "col-span-full text-sm text-emerald-200";
      }
    } catch (error) {
      console.error("Could not submit accommodation report:", error);
      if (status) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "";
        status.textContent = code === "permission-denied"
          ? "You have already reported this listing."
          : "The report could not be submitted. Check your connection and try again.";
        status.className = "col-span-full text-sm text-rose-300";
      }
    } finally {
      activeSubmissions.delete(reportKey);
      if (submitButton) submitButton.disabled = false;
    }
  });
}

async function renderRequestsPage(): Promise<void> {
  if (!context) return;
  renderShell("Viewing requests for you and your listings", '<div id="viewingRequestsList" class="space-y-3"><p class="text-white/60">Loading requests...</p></div>');
  try {
    const requests: Promise<QuerySnapshot<DocumentData>>[] = [
      getDocs(query(collection(db, "viewingRequests"), where("requesterUid", "==", context.uid), orderBy("createdAt", "desc"), limit(50))),
      getDocs(query(collection(db, "viewingRequests"), where("ownerUid", "==", context.uid), orderBy("createdAt", "desc"), limit(50)))
    ];
    if (context.canManageListings()) {
      requests.push(getDocs(query(
        collection(db, "viewingRequests"),
        where("status", "==", "pending"),
        orderBy("createdAt", "desc"),
        limit(50)
      )));
    }
    const snapshots = await Promise.all(requests);
    const uniqueRequests = new Map<string, DocumentData & { id: string }>();
    snapshots.flatMap((snapshot) => snapshot.docs).forEach((item) => {
      uniqueRequests.set(item.id, { id: item.id, ...item.data() });
    });
    const target = context.app.querySelector<HTMLElement>("#viewingRequestsList");
    if (!target) return;
    const records = [...uniqueRequests.values()].sort((left, right) => {
      const leftTime = left.createdAt instanceof Timestamp ? left.createdAt.toMillis() : 0;
      const rightTime = right.createdAt instanceof Timestamp ? right.createdAt.toMillis() : 0;
      return rightTime - leftTime;
    });
    target.innerHTML = records.length
      ? records.map(renderViewingRequestCard).join("")
      : '<div class="accommodation-empty">No viewing requests yet.</div>';
    bindViewingRequestActions(target);
  } catch (error) {
    console.error("Could not load viewing requests:", error);
    const target = context.app.querySelector<HTMLElement>("#viewingRequestsList");
    if (target) target.innerHTML = '<div class="accommodation-error">Could not load viewing requests. Check your connection and permissions.</div>';
  }
}

function renderViewingRequestCard(request: DocumentData & { id: string }): string {
  const isOwner = request.ownerUid === context?.uid;
  const isRequester = request.requesterUid === context?.uid;
  const canModerate = context?.canManageListings() === true;
  const requestedFor = request.requestedFor instanceof Timestamp
    ? request.requestedFor.toDate().toLocaleString()
    : "Time unavailable";
  const suggestedFor = request.suggestedFor instanceof Timestamp
    ? request.suggestedFor.toDate().toLocaleString()
    : "";
  const ownerActions = isOwner || canModerate
    ? request.status === "pending" ? `
        <button type="button" class="acc-primary" data-request-action="accepted" data-request-id="${escapeHtml(request.id)}">Accept</button>
        <button type="button" class="acc-secondary" data-request-action="rejected" data-request-id="${escapeHtml(request.id)}">Reject</button>
        <div class="flex flex-wrap gap-2">
          <input type="datetime-local" data-suggest-time="${escapeHtml(request.id)}" aria-label="Suggest a new viewing time">
          <button type="button" class="acc-secondary" data-request-action="rescheduled" data-request-id="${escapeHtml(request.id)}">Suggest new time</button>
        </div>
      ` : ""
    : "";
  const cancelAction = isRequester && request.status === "pending"
    ? `<button type="button" class="acc-secondary" data-request-action="cancelled" data-request-id="${escapeHtml(request.id)}">Cancel request</button>`
    : "";
  return `
    <article class="accommodation-request-card">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <h3 class="m-0 text-lg font-bold text-white">${escapeHtml(request.listingName || request.listingId || "Hostel viewing")}</h3>
        <span class="accommodation-badge">${escapeHtml(request.status || "pending")}</span>
      </div>
      <p class="mt-2 text-sm text-white/65">Requested for ${escapeHtml(requestedFor)}</p>
      ${suggestedFor ? `<p class="text-sm text-purple-200">Suggested time: ${escapeHtml(suggestedFor)}</p>` : ""}
      ${request.message ? `<p class="text-sm text-white/70">Student message: ${escapeHtml(request.message)}</p>` : ""}
      ${request.responseMessage ? `<p class="text-sm text-white/70">Response: ${escapeHtml(request.responseMessage)}</p>` : ""}
      <p class="text-xs text-white/45">${isOwner ? "You are the listing owner." : isRequester ? "You sent this request." : "Administrator view."}</p>
      <div class="mt-3 flex flex-wrap gap-2">${ownerActions}${cancelAction}</div>
    </article>
  `;
}

function bindViewingRequestActions(root: HTMLElement): void {
  root.querySelectorAll<HTMLButtonElement>("[data-request-action]").forEach((button) => {
    button.addEventListener("click", async () => {
      const requestId = button.dataset.requestId;
      const action = button.dataset.requestAction;
      if (!context || !requestId || !action) return;
      const update: DocumentData = { status: action, updatedAt: serverTimestamp() };
      if (action === "accepted" || action === "rejected" || action === "rescheduled") {
        update.respondedAt = serverTimestamp();
        update.responseMessage = action === "rescheduled" ? "A new viewing time was suggested." : "";
      }
      if (action === "rescheduled") {
        const timeInput = root.querySelector<HTMLInputElement>(`[data-suggest-time="${CSS.escape(requestId)}"]`);
        const suggestedDate = timeInput?.value ? new Date(timeInput.value) : null;
        if (!suggestedDate || !Number.isFinite(suggestedDate.getTime()) || suggestedDate.getTime() <= Date.now()) {
          alert("Choose a future date and time before suggesting a new viewing.");
          return;
        }
        update.suggestedFor = Timestamp.fromDate(suggestedDate);
      }
      try {
        await updateDoc(doc(db, "viewingRequests", requestId), update);
        await renderRequestsPage();
      } catch (error) {
        console.error("Could not update viewing request:", error);
        alert("The viewing request could not be updated. Check your connection and permissions.");
      }
    });
  });
}

async function renderModerationPage(): Promise<void> {
  if (!context) return;
  if (!context.canManageListings()) {
    await openPage("home");
    return;
  }
  renderShell("Review listings and reports. Verification is separate from approval.", `
    <section class="mb-8">
      <h2 class="text-xl font-bold text-white">Pending listings</h2>
      <div id="pendingAccommodationListings" class="accommodation-listing-grid"><p class="text-white/60">Loading listings...</p></div>
    </section>
    <section>
      <h2 class="text-xl font-bold text-white">Open reports</h2>
      <div id="openAccommodationReports" class="space-y-3"><p class="text-white/60">Loading reports...</p></div>
    </section>
  `);
  try {
    const [listingSnapshot, reportSnapshot] = await Promise.all([
      getDocs(query(
        collection(db, "accommodations"),
        where("moderationStatus", "==", "pending"),
        orderBy("createdAt", "desc"),
        limit(50)
      )),
      getDocs(query(
        collection(db, "accommodationReports"),
        where("status", "==", "open"),
        orderBy("createdAt", "desc"),
        limit(50)
      ))
    ]);
    const target = context.app.querySelector<HTMLElement>("#pendingAccommodationListings");
    const records = listingSnapshot.docs
      .map((item) => normalizeListing(item.id, item.data(), "accommodations"))
      .filter((item): item is AccommodationListing => item !== null);
    if (target) {
      target.innerHTML = records.length
        ? records.map((listing) => `
            <article class="accommodation-card">
              ${renderListingCard(listing)}
              <div class="flex flex-wrap gap-2 p-4 pt-0">
                <button type="button" class="acc-primary" data-moderation="approved" data-listing-id="${escapeHtml(listing.id)}">Approve listing</button>
                <button type="button" class="acc-secondary" data-moderation="rejected" data-listing-id="${escapeHtml(listing.id)}">Reject listing</button>
                <button type="button" class="acc-secondary" data-verify="true" data-listing-id="${escapeHtml(listing.id)}">Mark verified</button>
              </div>
            </article>
          `).join("")
        : '<div class="accommodation-empty">No listings are waiting for review.</div>';
      bindListingCardActions(target, records);
      target.querySelectorAll<HTMLButtonElement>("[data-moderation]").forEach((button) => {
        button.addEventListener("click", () => void moderateListing(
          button.dataset.listingId ?? "",
          button.dataset.moderation ?? ""
        ));
      });
      target.querySelectorAll<HTMLButtonElement>("[data-verify]").forEach((button) => {
        button.addEventListener("click", () => void setListingVerification(button.dataset.listingId ?? "", true));
      });
    }

    const reportTarget = context.app.querySelector<HTMLElement>("#openAccommodationReports");
    if (reportTarget) {
      reportTarget.innerHTML = reportSnapshot.empty
        ? '<div class="accommodation-empty">No open reports.</div>'
        : reportSnapshot.docs.map((item) => {
          const report = item.data();
          return `
            <article class="accommodation-request-card">
              <h3 class="m-0 text-white">Listing ${escapeHtml(report.listingId)}</h3>
              <p class="text-sm text-white/65">${escapeHtml(report.reason)} · ${escapeHtml(report.details)}</p>
              <p class="text-xs text-white/45">Reporter: ${escapeHtml(report.reporterUid)} · ${escapeHtml(formatDate(report.createdAt))}</p>
              <button type="button" class="acc-secondary" data-resolve-report="${escapeHtml(item.id)}">Mark reviewed</button>
            </article>
          `;
        }).join("");
      reportTarget.querySelectorAll<HTMLButtonElement>("[data-resolve-report]").forEach((button) => {
        button.addEventListener("click", async () => {
          try {
            await updateDoc(doc(db, "accommodationReports", button.dataset.resolveReport ?? ""), {
              status: "reviewed",
              reviewedBy: context?.uid,
              updatedAt: serverTimestamp()
            });
            await renderModerationPage();
          } catch (error) {
            console.error("Could not update accommodation report:", error);
            alert("The report could not be updated.");
          }
        });
      });
    }
  } catch (error) {
    console.error("Could not load accommodation moderation data:", error);
    const pending = context.app.querySelector<HTMLElement>("#pendingAccommodationListings");
    const reports = context.app.querySelector<HTMLElement>("#openAccommodationReports");
    if (pending) pending.innerHTML = '<div class="accommodation-error">Could not load pending listings.</div>';
    if (reports) reports.innerHTML = '<div class="accommodation-error">Could not load reports.</div>';
  }
}

async function moderateListing(listingId: string, moderationStatus: string): Promise<void> {
  if (!context?.canManageListings() || !listingId || !["approved", "rejected"].includes(moderationStatus)) return;
  try {
    await updateDoc(doc(db, "accommodations", listingId), {
      moderationStatus,
      updatedAt: serverTimestamp()
    });
    invalidateListingCaches();
    await renderModerationPage();
  } catch (error) {
    console.error("Could not moderate accommodation listing:", error);
    alert("The listing status could not be updated.");
  }
}

async function setListingVerification(listingId: string, verified: boolean): Promise<void> {
  if (!context?.canManageListings() || !listingId) return;
  try {
    await updateDoc(doc(db, "accommodations", listingId), {
      verificationStatus: verified ? "verified" : "unverified",
      verifiedBy: verified ? context.uid : null,
      verifiedAt: verified ? serverTimestamp() : null,
      updatedAt: serverTimestamp()
    });
    invalidateListingCaches();
    await renderModerationPage();
  } catch (error) {
    console.error("Could not update accommodation verification:", error);
    alert("Verification status could not be updated.");
  }
}


function mountDetailMap(listing: AccommodationListing, destinationId = listing.nearestDestinationId): void {
  const mapElement = context?.app.querySelector("#detailAccommodationMap");
  if (!mapElement) return;
  if (!activeMap) {
    activeMap = L.map(mapElement as HTMLElement, { zoomControl: true })
      .setView([listing.latitude, listing.longitude], 15);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors",
      maxZoom: 19
    }).addTo(activeMap);
    L.marker([listing.latitude, listing.longitude], {
      icon: L.icon({ iconUrl: hostelIcon, iconSize: [32, 32], iconAnchor: [16, 32] })
    }).addTo(activeMap).bindPopup(escapeHtml(listing.hostelName)).openPopup();
  }
  const destination = getDestination(destinationId);
  activeDestinationMarker?.remove();
  activeDestinationMarker = L.marker([destination.lat, destination.lng])
    .addTo(activeMap)
    .bindPopup(escapeHtml(destination.label));
  activeMap.setView([listing.latitude, listing.longitude], 15);
  window.setTimeout(() => activeMap?.invalidateSize(), 100);
}

async function displayWalkingRoute(
  listing: AccommodationListing,
  destination: CampusDestination,
  statusElementId: string
): Promise<void> {
  activeRouteController?.abort();
  const controller = new AbortController();
  activeRouteController = controller;
  const requestId = ++routeRequestId;
  let timedOut = false;
  const timeoutId = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 15_000);
  const status = context?.app.querySelector<HTMLElement>(`#${statusElementId}`);
  if (status) status.textContent = "Requesting an actual walking route...";
  activeRouteLine?.remove();
  activeRouteLine = null;
  try {
    const route = await getWalkingRoute(listing, destination, controller.signal);
    if (requestId !== routeRequestId) return;
    if (status) {
      status.textContent = `OpenRouteService walking route: ${(route.distanceMeters / 1000).toFixed(2)} km, approximately ${Math.max(1, Math.round(route.durationSeconds / 60))} minutes. Cached locally for up to 7 days.`;
    }
    if (route.coordinates.length > 1 && activeMap) {
      activeRouteLine = L.polyline(
        route.coordinates.map(([lng, lat]) => [lat, lng] as L.LatLngTuple),
        { color: "#a78bfa", weight: 5, opacity: 0.85 }
      ).addTo(activeMap);
      activeMap.fitBounds(activeRouteLine.getBounds(), { padding: [24, 24] });
    } else if (status) {
      status.textContent += " Route distance and time are available; the service did not return drawable geometry.";
    }
  } catch (error) {
    if (requestId !== routeRequestId) return;
    if (error instanceof DOMException && error.name === "AbortError") {
      if (timedOut && status) status.textContent = "Walking route request timed out. Please try again.";
      return;
    }
    console.error("Could not calculate the hostel walking route:", error);
    if (status) {
      status.textContent = error instanceof Error
        ? error.message
        : "Walking route unavailable. No route estimate is being shown.";
    }
  } finally {
    window.clearTimeout(timeoutId);
    if (activeRouteController === controller) activeRouteController = null;
  }
}
