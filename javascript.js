import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocs,
  getFirestore,
  onSnapshot,
  updateDoc
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// ===== DUPLICATE PLACE CLEANUP =====
async function removeDuplicatePlaces() {
  console.log("🧹 STARTING DUPLICATE CLEANUP...");

  const snapshot = await getDocs(collection(db, "places"));

  const seen = new Map();
  const duplicates = [];

  snapshot.forEach((documentSnapshot) => {
    const data = documentSnapshot.data();

    if (!data.name) return;

    // Normalize the address so formatting differences don't create separate entries
    const normalizedAddress = String(data.name)
      .toLowerCase()
      .trim()
      .replace(/\s+/g, " ")
      .replace(/\s*,\s*/g, ",")
      .replace(/\s*-\s*/g, "-");

    console.log(
      "Checking:",
      data.name,
      "→",
      normalizedAddress
    );

    if (seen.has(normalizedAddress)) {
      duplicates.push(documentSnapshot.id);

      console.log(
        "🗑️ DUPLICATE FOUND:",
        data.name,
        "ID:",
        documentSnapshot.id
      );
    } else {
      seen.set(normalizedAddress, documentSnapshot.id);
    }
  });

  console.log("📋 Firebase documents:", snapshot.size);
  console.log("🗑️ Duplicates found:", duplicates.length);

  // Dubbele locaties verwijderen
  for (const duplicateId of duplicates) {
    try {
      await deleteDoc(doc(db, "places", duplicateId));
      console.log("✅ Deleted duplicate:", duplicateId);
    } catch (error) {
      console.error(
        "❌ Could not delete duplicate:",
        duplicateId,
        error
      );
    }
  }

  console.log("🎉 DUPLICATE CLEANUP FINISHED");
}
// ===== STATE =====
let adminMode = false;   // true = admin features enabled
let activePlace = null;  // currently selected place
let markers = [];        // leaflet markers on map
let isAdding = false;    // future: add-mode state
let editingPlace = null; // currently edited place
let places = [];
let sharedKeywords = [];
let fuse; // declare first
let isImporting = false; // prevent snapshot updates during import

const photoFolderUrl = "file:///C:/Users/junoz/OneDrive%20-%20Ghielens/data/100%20jaar/aaa";

// ===== DATA AND SERVICE CONFIGURATION =====
const firebaseConfig = {
  apiKey: "AIzaSyDX-AIGkfhSEfBRDt-SRrJyVWRlmtxs7qE",
  authDomain: "project-ghielens.firebaseapp.com",
  projectId: "project-ghielens",
  storageBucket: "project-ghielens.firebasestorage.app",
  messagingSenderId: "720120279485",
  appId: "1:720120279485:web:96b0791f6206dad21ea2d4"
};
const app = initializeApp(firebaseConfig);
const db = getFirestore(app, "default");
const auth = getAuth(app);
const SUPABASE_URL = "https://ekhxcltruzmufagywohk.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_CaBc-GUPScR3dWAtxRW5GQ_S2FfB6HW";
const SUPABASE_BUCKET = "place-photos";
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  accessToken: async () => {
    const user = auth.currentUser;
    return user ? user.getIdToken() : null;
  }
});
console.log(app.options.projectId, "Firestore database: default");

// ===== FUZZY SEARCH SETUP =====
function initFuse() {
  fuse = new Fuse(places, {
    keys: ["name", "keyword", "latString", "ingString"],
    threshold: 0.4,
    minMatchCharLength: 2
  });
}

// ===== COORDINATE NORMALIZATION AND EXTRACTION =====
function normalizePlaceCoordinates(place) {
  place.lat = parseCoord(place.lat);
  place.ing = parseCoord(place.ing);

  return place;
}

function normalizeKeywordList(...values) {
  const keywords = values
    .flatMap(value => Array.isArray(value) ? value : [value])
    .flatMap(value => String(value || "").split(/[,;\n|]+/))
    .map(keyword => keyword.trim())
    .filter(Boolean);
  const seen = new Set();

  return keywords.filter(keyword => {
    const normalized = keyword.toLocaleLowerCase();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function parseCoord(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  const cleaned = String(value)
    .trim()
    .replace(",", ".")
    .replace(/[^0-9.-]/g, ""); // removes weird Excel junk

  const num = Number(cleaned);

  return Number.isFinite(num) ? num : null;
}

function getCoordinates(data) {
  const lat = parseCoord(
    data?.lat ?? data?.Lat ?? data?.latitude ?? data?.Latitude ?? data?.y ?? data?.Y
  );
  const ing = parseCoord(
    data?.ing ?? data?.Ing ?? data?.lng ?? data?.Lng ?? data?.lon ?? data?.Lon ??
      data?.longitude ?? data?.Longitude ?? data?.long ?? data?.Long ?? data?.x ?? data?.X
  );

  return { lat, ing };
}

function parseLatLngFromString(value) {

  if (value === null || value === undefined) return null;

  const text = String(value).trim();

  const match =
    text.match(/(-?\d+(?:[.,]\d+)?)\s*[,;/]\s*(-?\d+(?:[.,]\d+)?)/)
    ||
    text.match(/(-?\d+(?:[.,]\d+)?)\s+(-?\d+(?:[.,]\d+)?)/);

  if (!match) return null;

  const lat = parseFloat(match[1].replace(",", "."));
  const ing = parseFloat(match[2].replace(",", "."));

  // Reject values that cannot realistically be Belgian coordinates.
  // This prevents house numbers such as "4, 78" from being treated
  // as latitude/longitude.
  if (lat < 49 || lat > 52 || ing < 2 || ing > 7) {
    return null;
  }

  return {
    lat,
    ing
  };
}

function extractLatLngFromRow(row) {
  const lat = row?.lat ?? row?.Lat ?? row?.latitude ?? row?.Latitude ?? row?.y ?? row?.Y;
  const ing = row?.ing ?? row?.Ing ?? row?.lng ?? row?.Lng ?? row?.lon ?? row?.Lon ??
    row?.longitude ?? row?.Longitude ?? row?.long ?? row?.Long ?? row?.x ?? row?.X;

  if (lat != null && ing != null) {
    return { lat, ing };
  }

  const combined = row?.coordinates ?? row?.Coordinates ?? row?.coordinate ?? row?.Coordinate ??
    row?.latlng ?? row?.LatLng ?? row?.["Lat/Lng"] ?? row?.location ?? row?.Location ??
    row?.geo ?? row?.Geo ?? row?.coords ?? row?.Coords;

  const parsed = parseLatLngFromString(combined);
  if (parsed) {
    return parsed;
  }

  for (const key in row) {
    if (typeof row[key] === "string") {
      const parsedField = parseLatLngFromString(row[key]);
      if (parsedField) {
        return parsedField;
      }
    }
  }

  return { lat: null, ing: null };
}

// ===== FIRESTORE PLACE SYNC =====
function loadPlaces() {
  console.log("Locaties worden geladen...");
  console.log("🔥 loadPlaces() CALLED");
  // FIX: Collection changed from "locations" to "places" to match your add/edit methods
  onSnapshot(collection(db, "places"), (snapshot) => {
    console.log("Snapshot size:", snapshot ? snapshot.size : 0);

      if (isImporting) {
        console.log("⏸️ Skipping render during Excel import");
        return;
      }

      if (!snapshot || snapshot.size === 0) {
        console.warn("Geen documenten gevonden in het Firebase-pad! Controleer de collectie naam.");
        initFuse();
        applyPlaceFilters();
        return;
      }

      // Clear old markers only when we have new snapshot data
      markers.forEach(marker => map.removeLayer(marker));
      markers = [];

      // Build firebasePlaces from snapshot
      const firebasePlaces = snapshot.docs.map(doc => {
      const data = doc.data();
      
      // Pull coordinates using your custom structural fallback function
      const { lat, ing } = getCoordinates(data);

      console.log("Firebase doc coordinates:", {
        id: doc.id,
        raw: data,
        lat,
        ing
      });

      const place = normalizePlaceCoordinates({
        id: doc.id,
        name: data.name || "Untitled",
        lat,
        ing,
        description: data.description || "",
        image: sanitizeImageArray(data.image || data.images || data.img || ""),
        keyword: normalizeKeywordList(data.keyword, data.keywords)
      });

      // Render Leaflet marker safely if coordinate data evaluates successfully
      if (place.lat !== null && place.ing !== null) {
          // Leaflet expects [latitude, longitude]
        const marker = L.marker([place.lat, place.ing])
  .addTo(map);

place.marker = marker;

marker.on("click", () => {
  showDetails(place);
});

markers.push(marker);
      } else {
          console.warn(`Locatie-ID ${doc.id} overgeslagen: Ongeldige coördinaten`, data);
      }

      return place;
    });

    // Replace places completely with Firebase data (no duplicates)
    places = firebasePlaces
      .sort((a, b) =>
        String(a.name || "").localeCompare(
          String(b.name || ""),
          "nl",
          { sensitivity: "base" }
        )
      );

    console.log("✅ Loaded from Firebase. Total places:", places.length, places.map(p => p.name));

    if (!fuse) initFuse(); else fuse.setCollection(places);
    applyPlaceFilters();
  }, (err) => {
    console.error("Firebase subscription error:", err);
  });
}

function loadSharedKeywords() {
  onSnapshot(collection(db, "keywords"), snapshot => {
    sharedKeywords = snapshot.docs.map(document => ({
      id: document.id,
      name: document.data().name
    }));

    renderSharedKeywords();
  });
}

function renderSharedKeywords() {
  keywordOptionsContainer.innerHTML = "";
  adminKeywordList.innerHTML = "";

  sharedKeywords.forEach(keyword => {
    const label = document.createElement("label");
    const checkbox = document.createElement("input");

    checkbox.type = "checkbox";
    checkbox.value = keyword.name;

    label.appendChild(document.createTextNode(" " + keyword.name));
    label.appendChild(checkbox);
    keywordOptionsContainer.appendChild(label);

    const adminItem = document.createElement("div");
    const name = document.createElement("span");
    const deleteButton = document.createElement("button");

    name.textContent = keyword.name;
    deleteButton.textContent = "Verwijderen";
    deleteButton.type = "button";
    deleteButton.addEventListener("click", () => {
      deleteSharedKeyword(keyword.id);
    });

    adminItem.appendChild(name);
    adminItem.appendChild(deleteButton);
    adminKeywordList.appendChild(adminItem);
  });
}

async function addSharedKeyword() {
  if (!adminMode) return;

  const name = newKeywordInput.value.trim();

  if (!name) return;

  const alreadyExists = sharedKeywords.some(keyword =>
    keyword.name.toLocaleLowerCase("nl") === name.toLocaleLowerCase("nl")
  );

  if (alreadyExists) {
    alert("Dit trefwoord bestaat al.");
    return;
  }

  try {
    await addDoc(collection(db, "keywords"), { name });
    newKeywordInput.value = "";
  } catch (error) {
    console.error("Fout bij toevoegen trefwoord:", error);
    alert("Het trefwoord kon niet worden toegevoegd.");
  }
}

async function deleteSharedKeyword(keywordId) {
  if (!adminMode) return;

  const confirmed = confirm(
    "Weet je zeker dat je dit trefwoord wilt verwijderen?"
  );

  if (!confirmed) return;

  try {
    await deleteDoc(doc(db, "keywords", keywordId));
  } catch (error) {
    console.error("Fout bij verwijderen trefwoord:", error);
    alert("Het trefwoord kon niet worden verwijderd.");
  }
}

// ===== MAP SETUP =====
const map = L.map('map').setView([51.2194, 4.4025], 13);

L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap-bijdragers'
}).addTo(map);

let mapResizeFrame = null;
function scheduleMapResize() {
  if (mapResizeFrame !== null) {
    cancelAnimationFrame(mapResizeFrame);
  }

  mapResizeFrame = requestAnimationFrame(() => {
    mapResizeFrame = null;
    map.invalidateSize({ pan: false });
  });
}

function updateAppHeight() {
  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  document.documentElement.style.setProperty("--app-height", `${viewportHeight}px`);
  scheduleMapResize();
}

updateAppHeight();
window.addEventListener("resize", updateAppHeight);
window.addEventListener("orientationchange", updateAppHeight);
window.visualViewport?.addEventListener("resize", updateAppHeight);

if ("ResizeObserver" in window) {
  new ResizeObserver(scheduleMapResize).observe(document.getElementById("map"));
}

map.on("click", function(e) {
    if (!adminMode || !isAdding) return;

    document.getElementById("m_lat").value = e.latlng.lat;
    document.getElementById("m_ing").value = e.latlng.lng;
    document.getElementById("addModal").style.display = "block";

    isAdding = false;
});

// ===== CURRENT LOCATION =====
let myLocationMarker = null;
let myLocationCircle = null;
let locationWatcher = null;

// Red version of the original Leaflet pin
const redLocationIcon = L.icon({
    iconUrl: "https://raw.githubusercontent.com/pointhi/leaflet-color-markers/master/img/marker-icon-red.png",
    shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
    iconSize: [25, 41],
    iconAnchor: [12, 41],
    popupAnchor: [1, -34],
    shadowSize: [41, 41]
});

document.getElementById("locateMe").addEventListener("click", function () {
    if (!navigator.geolocation) {
        alert("Je browser ondersteunt het delen van je locatie niet.");
        return;
    }

    if (locationWatcher !== null) {
        navigator.geolocation.clearWatch(locationWatcher);
    }

    locationWatcher = navigator.geolocation.watchPosition(
        function (position) {
            const lat = position.coords.latitude;
            const lng = position.coords.longitude;
            const accuracy = position.coords.accuracy;
            const location = [lat, lng];

            const popupContent =
                `Je bevindt je hier<br>Nauwkeurigheidsstraal: ±${Math.round(accuracy)} meter`;

            if (!myLocationMarker) {
                myLocationMarker = L.marker(location, {
                    icon: redLocationIcon
                }).addTo(map);

                myLocationMarker
                    .bindPopup(popupContent)
                    .openPopup();

                myLocationCircle = L.circle(location, {
                    radius: accuracy,
                    color: "#d32f2f",
                    fillColor: "#f44336",
                    fillOpacity: 0.12
                }).addTo(map);

                map.setView(location, 16);
            } else {
                myLocationMarker.setLatLng(location);
                myLocationMarker.setPopupContent(popupContent);

                myLocationCircle.setLatLng(location);
                myLocationCircle.setRadius(accuracy);
            }
        },
        function (error) {
            if (error.code === 1) {
                alert("Sta locatietoegang toe in je browser.");
            } else if (error.code === 2) {
                alert("Je locatie is momenteel niet beschikbaar.");
            } else {
                alert("Het bepalen van je locatie duurde te lang. Probeer het opnieuw.");
            }

            if (locationWatcher !== null) {
                navigator.geolocation.clearWatch(locationWatcher);
                locationWatcher = null;
            }
        },
        {
            enableHighAccuracy: true,
            maximumAge: 5000,
            timeout: 15000
        }
    );
});
// ===== UI ELEMENTS =====
const listContainer = document.getElementById("list");
const detailsContainer = document.getElementById("details");
const streetSearchInput = document.getElementById("streetSearch");
const keywordOptionsContainer = document.getElementById("keywordOptions");
const keywordAdmin = document.getElementById("keywordAdmin");
const newKeywordInput = document.getElementById("newKeyword");
const addKeywordBtn = document.getElementById("addKeywordBtn");
const adminKeywordList = document.getElementById("adminKeywordList");
addKeywordBtn.addEventListener("click", addSharedKeyword);
// ===== IMAGE URL NORMALIZATION =====
function normalizeImageList(value) {
  if (!value) return [];

  if (Array.isArray(value)) {
    return value
      .map(item => String(item).trim())
      .filter(item => item !== "");
  }

  if (typeof value !== "string") {
    return [String(value).trim()].filter(item => item !== "");
  }

  const trimmed = value.trim();
  if (!trimmed) return [];

  if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map(item => String(item).trim())
          .filter(item => item !== "");
      }
    } catch (err) {
      // ignore malformed JSON and fall through to string parsing below
    }
  }

  return trimmed
    .split(/\s*[\n;|]+\s*/)
    .map(item => item.trim())
    .filter(item => item !== "");
}

function sanitizeImageArray(value) {
  const images = normalizeImageList(value);

  return images.filter(image => {
    if (!image || typeof image !== "string") return false;

    const trimmed = image.trim();
    if (!trimmed) return false;

    const isHttpUrl = /^https?:\/\//i.test(trimmed);
    const isDataUrl = /^data:/i.test(trimmed);
    const isBlobUrl = /^blob:/i.test(trimmed);
    const isRelativeAsset = trimmed.startsWith("images/") || trimmed.startsWith("./") || trimmed.startsWith("/");
    const isLocalFileUrl = /^file:\/\//i.test(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed);

    if (isHttpUrl || isDataUrl || isBlobUrl || isRelativeAsset) {
      return true;
    }

    if (isLocalFileUrl) {
      console.warn("Ignoring local file URL in saved image data:", trimmed);
      return false;
    }

    console.warn("Ignoring unsupported image value in saved image data:", trimmed);
    return false;
  });
}

function getImagesForPlace(place) {
  if (!place) return [];

  const rawImages = place.images || place.image || place.img || [];
  const images = sanitizeImageArray(rawImages);

  return images.filter(image => {
    const trimmed = String(image).trim();
    if (!trimmed) return false;

    if (/^https?:\/\//i.test(trimmed) || /^data:/i.test(trimmed) || /^blob:/i.test(trimmed)) {
      return true;
    }

    if (trimmed.startsWith("images/") || trimmed.startsWith("./") || trimmed.startsWith("/")) {
      return true;
    }

    console.warn("Dropping invalid image reference before gallery render:", trimmed);
    return false;
  });
}

console.log("getImagesForPlace() function defined.");

// ===== IMAGE GALLERY =====
function buildGalleryHtml(imageUrls) {
  if (!imageUrls || imageUrls.length === 0) return "";

  const safeUrls = imageUrls.map(String);
  const dots = safeUrls.map((url, index) => `
    <button type="button" class="gallery-dot ${index === 0 ? "active" : ""}" data-index="${index}" data-url="${url}" aria-label="Ga naar afbeelding ${index + 1}"></button>
  `).join("");

  return `
    <div class="image-gallery" data-current="0" data-total="${safeUrls.length}">
      <img class="gallery-main-image" src="${safeUrls[0]}" alt="Afbeelding 1" onerror="this.style.display='none'">
      <div class="gallery-dots">${dots}</div>
    </div>
  `;
}

function getGalleryImageUrls(gallery) {
  if (!gallery) return [];
  if (Array.isArray(gallery.__imageUrls) && gallery.__imageUrls.length) {
    return gallery.__imageUrls;
  }

  return Array.from(gallery.querySelectorAll(".gallery-dot"))
    .map(dot => dot.dataset.url || "")
    .filter(Boolean);
}

function setGalleryIndex(gallery, index) {
  if (!gallery) return;

  const imageUrls = getGalleryImageUrls(gallery);
  const total = imageUrls.length || Number(gallery.dataset.total || 0);
  const safeIndex = total > 0 ? ((index % total) + total) % total : 0;

  const mainImage = gallery.querySelector(".gallery-main-image");
  const dots = gallery.querySelectorAll(".gallery-dot");

  if (mainImage && imageUrls.length) {
    const imageUrl = imageUrls[safeIndex];
    mainImage.src = imageUrl;
    mainImage.alt = `Afbeelding ${safeIndex + 1}`;
    mainImage.style.display = "block";
  }

  dots.forEach((dot, i) => {
    dot.classList.toggle("active", i === safeIndex);
  });

  gallery.dataset.current = String(safeIndex);
}

function attachGalleryControls(popupElement) {
  if (!popupElement) return;

  const gallery = popupElement.querySelector(".image-gallery");
  if (!gallery) return;

  const total = Number(gallery.dataset.total || 0);
  if (total <= 1) return;

  gallery.__imageUrls = Array.from(gallery.querySelectorAll(".gallery-dot"))
    .map(dot => dot.dataset.url || "")
    .filter(Boolean);

  gallery.querySelectorAll(".gallery-dot").forEach(dot => {
    dot.onclick = () => {
      setGalleryIndex(gallery, Number(dot.dataset.index || 0));
    };
  });
}
// ===== PLACE DETAILS DISPLAY =====
function showDetails(place) {
  if (activePlace === place) {
    activePlace = null;

    if (place.marker) {
      place.marker.closePopup();
    }

    return;
  }

  activePlace = place;
  const imageUrls = getImagesForPlace(place);
  console.info(`Showing details for ${place.name} with ${imageUrls.length} valid image URL(s):`, imageUrls);

  if (place.marker) {
    // Keep the marker centered when opening details
    if (place.lat != null && place.ing != null) {
      map.setView([place.lat, place.ing], 17);
    }

    const directImagesHtml = imageUrls.length
      ? imageUrls.map(url => `<img src="${url}" class="popup-image" alt="${place.name}" onerror="this.style.display='none'">`).join("")
      : "";

    const popupContent = `
      <div class="location-popup">
        <h3>${place.name}</h3>

        ${buildGalleryHtml(imageUrls) || `<div class="detail-image-stack">${directImagesHtml}</div>`}

        <p>${place.description || ""}</p>

        ${adminMode ? `
          <button class="popup-edit-btn">Bewerken</button>
          <button class="popup-delete-btn">Verwijderen</button>
        ` : ""}
      </div>
    `;

    place.marker.once("popupopen", () => {
      const popup = place.marker.getPopup().getElement();

      if (!popup) return;

      const popupContentElement = popup.querySelector(".leaflet-popup-content");
      if (popupContentElement) {
        ["touchstart", "touchmove", "touchend", "pointerdown", "pointermove", "pointerup"]
          .forEach(eventName => {
            popupContentElement.addEventListener(eventName, event => {
              event.stopPropagation();
            });
          });
      }

      attachGalleryControls(popup);

      const editBtn = popup.querySelector(".popup-edit-btn");
      const deleteBtn = popup.querySelector(".popup-delete-btn");

      if (editBtn) {
        editBtn.addEventListener("click", () => {
          editLocation(place);
        });
      }

      if (deleteBtn) {
        deleteBtn.addEventListener("click", () => {
          deleteLocation(place);
        });
      }
    });

    // Register the popup handler before opening it. Leaflet can fire
    // `popupopen` immediately, so registering afterward leaves the gallery
    // dots visible but without click handlers.
    place.marker
      .bindPopup(popupContent)
      .openPopup();
  }

  // Details should only appear in the map popup; the sidebar detail panel stays empty.
  detailsContainer.innerHTML = "";
}
// ===== ADD LOCATION MODAL =====
function startAddLocation() {
  if (!adminMode) return;
  document.getElementById("addModal").style.display = "block";
}
function startMapPick() {
  if (!adminMode) return;

  isAdding = true;
  alert("Klik op een locatie op de kaart.");
}
function confirmAdd() {
  const name = document.getElementById("m_name").value;
  const lat = parseCoord(document.getElementById("m_lat").value);
  const ing = parseCoord(document.getElementById("m_ing").value);
  const desc = document.getElementById("m_desc").value;
  const img = document.getElementById("m_img").value;
  const keywordInput = document.getElementById("m_keywords").value;

  const newPlace = normalizePlaceCoordinates({
    name,
    lat,
    ing,
    description: desc,
    image: normalizeImageList(img),
    keyword: keywordInput
      .split(",")
      .map(k => k.trim())
      .filter(k => k !== "")
  });

 addDoc(collection(db, "places"), newPlace).then(docRef => {

  newPlace.id = docRef.id;

  places.push(newPlace);

  if (!fuse) initFuse();
  else fuse.setCollection(places);

  applyPlaceFilters();

});

// clear add modal fields for next use
document.getElementById("m_name").value = "";
document.getElementById("m_lat").value = "";
document.getElementById("m_ing").value = "";
document.getElementById("m_desc").value = "";
document.getElementById("m_img").value = "";
document.getElementById("m_keywords").value = "";

closeAddModal();

}

function closeAddModal() {
  document.getElementById("addModal").style.display = "none";
}

function clearDetails() {
  detailsContainer.innerHTML = "";
  activePlace = null;
}

// ===== ADMIN PLACE MANAGEMENT =====
function editLocation(place) {
  editingPlace = place;

  document.getElementById("e_name").value = place.name;
  document.getElementById("e_lat").value = place.lat ?? "";
  document.getElementById("e_ing").value = place.ing ?? "";
  document.getElementById("e_desc").value = place.description;
  document.getElementById("e_img").value = place.image;
  document.getElementById("e_keywords").value = (place.keyword || []).join(",");
  document.getElementById("editModal").style.display = "block";

  editingPlace.lat = parseCoord(document.getElementById("e_lat").value);
  editingPlace.ing = parseCoord(document.getElementById("e_ing").value);
}
function confirmEdit() {
  if (!editingPlace) return;

  editingPlace.name = document.getElementById("e_name").value;
  editingPlace.lat = parseCoord(document.getElementById("e_lat").value);
  editingPlace.ing = parseCoord(document.getElementById("e_ing").value);
  editingPlace.latString = editingPlace.lat != null ? String(editingPlace.lat) : "";
  editingPlace.ingString = editingPlace.ing != null ? String(editingPlace.ing) : "";
  editingPlace.description = document.getElementById("e_desc").value;
  editingPlace.image = normalizeImageList(document.getElementById("e_img").value);

  editingPlace.keyword = document
    .getElementById("e_keywords")
    .value
    .split(",")
    .map(k => k.trim())
    .filter(k => k !== "");

  updateDoc(doc(db, "places", editingPlace.id), {
    name: editingPlace.name,
    lat: editingPlace.lat,
    ing: editingPlace.ing,
    description: editingPlace.description,
    image: editingPlace.image,
    keyword: editingPlace.keyword
  }).then(() => {
    loadPlaces();
  });

  closeEditModal();
}
function closeEditModal() {
  document.getElementById("editModal").style.display = "none";
}
function deleteLocation(place) {
  deleteDoc(doc(db, "places", place.id)).then(() => {
    loadPlaces();
  });
}

// ===== ADMIN UI =====
function updateUI() {
  const addBtn = document.getElementById("addBtn");
  const excelFile = document.getElementById("excelFile");
  const modal = document.getElementById("addModal");
  const loginForm = document.getElementById("loginForm");
  const passwordInput = document.getElementById("password");

  if (addBtn) addBtn.style.display = adminMode ? "inline-block" : "none";
  if (keywordAdmin) keywordAdmin.style.display = adminMode ? "block" : "none";
  if (excelFile) excelFile.style.display = adminMode ? "block" : "none";
  if (excelFile) excelFile.disabled = !adminMode;

  if (loginForm) loginForm.style.display = adminMode ? "none" : "block";
  document.getElementById("logoutBtn").style.display =
    adminMode ? "inline-block" : "none";

  if (!adminMode && modal) {
    modal.style.display = "none"; // 🔥 prevents stuck modal
  }

  if (passwordInput && !adminMode) {
    passwordInput.value = "";
  }

  if (addBtn) addBtn.onclick = startAddLocation;
  
  const pickMapBtn = document.getElementById("pickMapBtn");

  if (pickMapBtn) {
    pickMapBtn.style.display =
      adminMode ? "inline-block" : "none";

    pickMapBtn.onclick = startMapPick;
  }
}

// ===== PLACE LIST RENDERING =====
function renderPlaces(list) {
  const hasActiveSearch =
    streetSearchInput.value.trim() !== "" ||
    keywordOptionsContainer.querySelector('input[type="checkbox"]:checked') !== null;

  listContainer.classList.toggle("hidden", !hasActiveSearch);

  console.log(
    "renderPlaces called with:",
    Array.isArray(list) ? list.length : typeof list,
    "places"
  );

  console.log("📋 places currently contains:", places.length);

  // Always sort the visible list alphabetically
  list = [...list].sort((a, b) =>
    String(a.name || "").localeCompare(
      String(b.name || ""),
      "nl",
      {
        sensitivity: "base",
        numeric: true
      }
    )
  );

  console.log("🔤 SORTED LIST:", list.map(place => place.name));

  listContainer.innerHTML = "";

  markers.forEach(m => map.removeLayer(m));
  markers = [];

  list.forEach(place => {

    // Voeg eerst toe aan de lijst
    const item = document.createElement("div");
    item.textContent = place.name;
    item.onclick = () => showDetails(place);
    listContainer.appendChild(item);

    // Only skip marker creation if coordinates are missing
    const lat = parseCoord(place.lat);
    const ing = parseCoord(place.ing);

    if (!Number.isFinite(lat) || !Number.isFinite(ing)) {
      console.warn("Skipping invalid marker coordinates:", place.name, {
        lat: place.lat,
        ing: place.ing,
        parsedLat: lat,
        parsedIng: ing
      });
      return;
    }

    const marker = L.marker([lat, ing]).addTo(map);
    place.marker = marker;
    marker.on("click", () => showDetails(place));

    markers.push(marker);
  });

  scheduleMapResize();
}

// ===== SEARCH =====

function applyPlaceFilters() {
    const streetQuery = streetSearchInput.value
        .trim()
        .toLocaleLowerCase("nl");

    const selectedKeywords = [
        ...keywordOptionsContainer.querySelectorAll(
            'input[type="checkbox"]:checked'
        )
    ].map(input => input.value.toLocaleLowerCase("nl"));

    const filteredPlaces = places.filter(place => {
        const address = String(place.name || "")
            .toLocaleLowerCase("nl");

        const placeKeywords = normalizeKeywordList(
            place.keyword
        ).map(keyword => keyword.toLocaleLowerCase("nl"));

        const matchesStreet =
            !streetQuery || address.includes(streetQuery);

        const matchesKeyword =
            selectedKeywords.length === 0 ||
            selectedKeywords.some(keyword =>
                placeKeywords.includes(keyword)
            );

        return matchesStreet && matchesKeyword;
    });

    renderPlaces(filteredPlaces);
}

// Update results when the street search changes.
streetSearchInput.addEventListener("input", applyPlaceFilters);

// Update results when a keyword checkbox changes.
keywordOptionsContainer.addEventListener("change", applyPlaceFilters);

// ===== ADMIN AUTHENTICATION =====

async function login() {
  const password = document.getElementById("password").value;

  try {
    await signInWithEmailAndPassword(
      auth,
      "juno.denis2008@gmail.com",
      password
    );

    adminMode = true;
    updateUI();

  } catch (error) {
    console.error("Firebase login error:", error);
    alert("Onjuist wachtwoord.");
  }
}

async function logout() {
  await signOut(auth);
  adminMode = false;
  updateUI();
}

// ===== SUPABASE IMAGE STORAGE =====
async function uploadImageToSupabase(image) {
  if (!auth.currentUser) {
    throw new Error("Log in met het Firebase-beheerdersaccount voordat je foto's uploadt.");
  }
  if (SUPABASE_PUBLISHABLE_KEY === "PASTE_SUPABASE_PUBLISHABLE_KEY_HERE") {
    throw new Error("Vul in javascript.js de Supabase-publicatiesleutel in bij SUPABASE_PUBLISHABLE_KEY.");
  }

  const filePath = `places/${crypto.randomUUID()}-${image.name}`;
  const { data, error } = await supabase.storage
    .from(SUPABASE_BUCKET)
    .upload(filePath, image.blob, {
      contentType: image.blob.type || "application/octet-stream"
    });

  if (error) throw error;

  const { data: { publicUrl } } = supabase.storage
    .from(SUPABASE_BUCKET)
    .getPublicUrl(data.path);

  return publicUrl;
}

function normalizeAddressKey(address) {
  return String(address || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// ===== EXCEL WORKBOOK IMPORT =====
window.addEventListener("load", () => {
  const excelFileInput = document.getElementById("excelFile");
  if (!excelFileInput) return;

  excelFileInput.addEventListener("change", event => {
    if (!adminMode) return;

    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async loadEvent => {
      isImporting = true;
      let successCount = 0;
      let errorCount = 0;
      let imageErrorCount = 0;
      let firestoreSaveErrorCount = 0;
      let matchedImageCount = 0;
      let extractedImageCount = null;
      let keywordColumnsFound = false;
      let keywordRecordCount = 0;

      try {
        // Read worksheet rows and extract embedded pictures from the same workbook.
        const workbookBytes = new Uint8Array(loadEvent.target.result);
        const workbook = XLSX.read(workbookBytes, { type: "array" });
        const firstSheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[firstSheetName];
        const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
        const sheetRowOffset = sheet["!ref"]
          ? XLSX.utils.decode_range(sheet["!ref"]).s.r
          : 0;
        const normalizeHeader = value =>
          String(value).replace(/[\uFEFF\u00A0]/g, " ").trim().toLowerCase();
        const addressHeaders = ["name", "address", "adres", "naam"];
        const headerRowIndex = rows
          .slice(0, 10)
          .findIndex(cells => cells.some(value => addressHeaders.includes(normalizeHeader(value))));
        const hasHeader = headerRowIndex >= 0;
        const headerNames = hasHeader
          ? rows[headerRowIndex].map(normalizeHeader)
          : [];
        const addressColumnIndex = hasHeader
          ? headerNames.findIndex(header => addressHeaders.includes(header))
          : 0;
        const firstDataRow = hasHeader ? headerRowIndex + 1 : 0;
        const keywordColumnIndexes = hasHeader
          ? headerNames.reduce((indexes, header, index) => {
              if (["keyword", "keywords"].includes(header)) indexes.push(index);
              return indexes;
            }, [])
          : [];
        keywordColumnsFound = keywordColumnIndexes.length > 0;
        if (keywordColumnsFound) {
          console.info(`Found ${keywordColumnIndexes.length} keyword column(s) in worksheet "${firstSheetName}".`);
        } else {
          console.warn(`Geen trefwoordkolom gevonden in werkblad "${firstSheetName}". Verwacht werd een kop genaamd "keyword" of "keywords".`);
        }
        let imagesByRow;
        try {
          imagesByRow = await window.extractWorkbookImages(workbookBytes, firstSheetName);
        } catch (extractionError) {
          throw new Error(`Excel picture extraction failed: ${extractionError.message}`);
        }
        extractedImageCount = Array.from(imagesByRow.values())
          .reduce((total, rowImages) => total + rowImages.length, 0);
        if (!extractedImageCount) {
          console.warn("Er zijn geen ingesloten afbeeldingen opgehaald. Controleer of het werkboek afbeeldingen bevat die aan het eerste werkblad zijn gekoppeld.");
        }
        const existingSnapshot = await getDocs(collection(db, "places"));
        const existingPlaces = new Map();

        // Index saved places by normalized address to update matches instead of duplicating them.
        existingSnapshot.docs.forEach(docSnap => {
          const data = docSnap.data();
          if (data.name) {
            existingPlaces.set(normalizeAddressKey(data.name), {
              id: docSnap.id,
              image: sanitizeImageArray(data.image || data.images || data.img || "")
            });
          }
        });

        for (let rowNumber = firstDataRow; rowNumber < rows.length; rowNumber++) {
          const cells = rows[rowNumber] || [];
          const address = String(cells[addressColumnIndex] || "").trim();
          if (!address) continue;

          const row = {};
          if (hasHeader) {
            headerNames.forEach((header, columnIndex) => {
              if (header) row[header] = cells[columnIndex];
            });
          }
          row.name = address;

          try {
            // Use coordinates from the worksheet when available; geocode the address otherwise.
            let coordinates = extractLatLngFromRow(row);
            if (coordinates.lat == null || coordinates.ing == null) {
              const geocoded = await geocodeAddress(address);
              if (geocoded) coordinates = geocoded;
            }

            // Associate extracted pictures with this worksheet row and upload them to storage.
            const imageUrls = [];
            const worksheetRow = rowNumber + sheetRowOffset;
            const rowImages = imagesByRow.get(worksheetRow) || [];
            matchedImageCount += rowImages.length;
            if (rowImages.length) {
              console.info(`Mapped ${rowImages.length} workbook image(s) from worksheet row ${worksheetRow + 1} to ${address}.`);
            }
            for (const picture of rowImages) {
              // Preserve existing photos when updating a place, and create a record for new addresses.
              try {
                const publicUrl = await uploadImageToSupabase(picture);
                imageUrls.push(publicUrl);
                console.info(`✅ Upload succeeded for ${address}: ${picture.name} -> ${publicUrl}`);
              } catch (uploadError) {
                imageErrorCount++;
                console.error(`❌ Supabase upload failed for ${address} (${picture.name}):`, uploadError);
              }
            }

            const descriptionKey = headerNames.find(header => ["description", "beschrijving", "omschrijving"].includes(header));
            const keywords = normalizeKeywordList(
              ...keywordColumnIndexes.map(columnIndex => cells[columnIndex])
            );
            const place = {
              name: address,
              description: descriptionKey ? row[descriptionKey] || "" : "",
              lat: parseCoord(coordinates.lat),
              ing: parseCoord(coordinates.ing),
              ...(keywordColumnIndexes.length ? { keyword: keywords } : {})
            };
            const normalizedAddress = normalizeAddressKey(address);
            const existingPlace = existingPlaces.get(normalizedAddress);
            const existingImages = sanitizeImageArray(existingPlace ? existingPlace.image : []);
            const mergedImages = [...new Set([...existingImages, ...imageUrls])];

            if (existingPlace) {
              place.image = mergedImages;
            } else {
              place.image = imageUrls;
            }

            try {
              if (existingPlace) {
                await updateDoc(doc(db, "places", existingPlace.id), place);
                existingPlace.image = place.image;
                console.info(`✅ Saved ${place.image.length} image URL(s) to Firestore for ${address}: ${place.image.join(", ")}`);
              } else {
                const docRef = await addDoc(collection(db, "places"), place);
                existingPlaces.set(normalizedAddress, { id: docRef.id, image: place.image });
                console.info(`✅ Added new Firestore place ${address} with ${place.image.length} image URL(s): ${place.image.join(", ")}`);
              }
            } catch (saveError) {
              errorCount++;
              firestoreSaveErrorCount++;
              console.error(`❌ Firestore save failed for ${address}:`, saveError);
              continue;
            }

            if (imageUrls.length === 0) {
              console.warn(`⚠️ Er zijn geen geldige afbeeldings-URL's geüpload voor ${address}; de locatie is zonder nieuwe foto's opgeslagen.`);
            }

            successCount++;
            if (keywords.length) keywordRecordCount++;
          } catch (error) {
            errorCount++;
            console.error(`Import failed for ${address}:`, error);
          }
        }

        await removeDuplicatePlaces();
      } catch (error) {
        errorCount++;
        console.error("Workbook import failed:", error);
        alert(`Het importeren van het werkboek is mislukt: ${error.message}`);
      } finally {
        // Resume live rendering and report the import outcome, including partial failures.
        isImporting = false;
        await loadPlaces();
        excelFileInput.value = "";
        console.log(`Import complete. Extracted pictures: ${typeof extractedImageCount === "number" ? extractedImageCount : "unavailable"}; matched workbook images: ${matchedImageCount}; places saved: ${successCount}; places saved with keywords: ${keywordRecordCount}; row/save errors: ${errorCount}; Firestore save errors: ${firestoreSaveErrorCount}; upload errors: ${imageErrorCount}.`);
        const importWarnings = [];
        if (!keywordColumnsFound) {
          importWarnings.push('Er is in het eerste werkblad geen kolom "keyword" of "keywords" gevonden, dus er zijn geen trefwoorden geïmporteerd.');
        } else if (keywordRecordCount === 0) {
          importWarnings.push("Er zijn trefwoordkolommen gevonden, maar er zijn geen trefwoorden met inhoud opgeslagen. Controleer de koprij en celwaarden.");
        }
        if (typeof extractedImageCount === "number" && extractedImageCount === 0) {
          importWarnings.push("Er zijn geen ingesloten afbeeldingen uit het eerste werkblad gehaald.");
        } else if (typeof extractedImageCount === "number" && matchedImageCount < extractedImageCount) {
          importWarnings.push(`${extractedImageCount - matchedImageCount} opgehaalde afbeelding(en) kwamen niet overeen met een adresregel met inhoud.`);
        }
        if (imageErrorCount) {
          importWarnings.push(`${imageErrorCount} foto-upload(s) mislukt; bestaande afbeeldingen zijn behouden.`);
        }
        if (firestoreSaveErrorCount) {
          importWarnings.push(`${firestoreSaveErrorCount} Firestore-opslagbewerkingen mislukt. Bekijk de browserconsole voor de betreffende adressen en fouten.`);
        }
        if (successCount) {
          console.info(`✅ Excel import finished: ${successCount} address row(s) saved successfully.`);
        }
        if (imageErrorCount || firestoreSaveErrorCount || importWarnings.length) {
          alert(`${successCount} adresregel(s) geïmporteerd. ${importWarnings.join(" ")}`);
        }
      }
    };

    reader.readAsArrayBuffer(file);
  });
});
 
// ===== APPLICATION STARTUP =====
window.addEventListener("load", () => {
  console.log("Page loaded - initializing app");
  loadPlaces();
  loadSharedKeywords();
  updateUI();

  scheduleMapResize();
});

// ===== EXCEL GEOCODING HELPERS =====
// Uses the existing `excelFile` input and the same Leaflet `map` instance.
let excelMarkers = [];
let excelBounds = L.latLngBounds();

function clearExcelMarkers() {
  excelMarkers.forEach(m => map.removeLayer(m));
  excelMarkers = [];
  excelBounds = L.latLngBounds();
}

async function geocodeAddress(address) {
  const searchAddress = address;
  const encodedAddress = encodeURIComponent(searchAddress);

  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&q=${encodedAddress}&countrycodes=be&limit=1`;

  try {
    // Wait 1 second before each request to respect Nominatim's rate limit
    await new Promise(resolve => setTimeout(resolve, 1000));

    const response = await fetch(url);

    if (!response.ok) {
      throw new Error(`Geocodering is mislukt: ${response.status}`);
    }

    const data = await response.json();

    if (data.length === 0) {
      console.warn("Geen coördinaten gevonden voor:", address);
      return null;
    }

    return {
      lat: parseFloat(data[0].lat),
      ing: parseFloat(data[0].lon)
    };

  } catch (error) {
    console.error("Geocodering mislukt voor:", address, error);
    return null;
  }
}

// ===== GEOCODE RESULT VALIDATION =====
function validateGeocodeResult(results, expectedCity) {
  // Try to find a result where display_name contains the expected city
  const match = results.find(r => 
    r.display_name.toLowerCase().includes(expectedCity.toLowerCase())
  );
  
  if (match) return match;
  
  // If no match, try with postal code or bounded search
  // (fallback strategy)
  return null;
}

window.confirmAdd = confirmAdd;
window.closeAddModal = closeAddModal;
window.confirmEdit = confirmEdit;
window.closeEditModal = closeEditModal;
window.login = login;
window.logout = logout;

// ===== SIDEBAR COLLAPSE CONTROL =====
const sidebar = document.getElementById("sidebar");
const toggleSidebar = document.getElementById("toggle-sidebar");

toggleSidebar.addEventListener("click", () => {
    const isCollapsed = sidebar.classList.toggle("collapsed");

    toggleSidebar.textContent = isCollapsed ? "▶" : "◀";
    toggleSidebar.setAttribute("aria-expanded", String(!isCollapsed));
    toggleSidebar.setAttribute(
        "aria-label",
        isCollapsed ? "Menu openen" : "Menu verbergen"
    );
    scheduleMapResize();

    if (window.innerWidth > 480) {
        toggleSidebar.style.left = isCollapsed ? "0" : "250px";
    }
});
// ===== ADMIN MENU TOGGLE =====
const adminMenuToggle = document.getElementById("adminMenuToggle");
const adminMenuContent = document.getElementById("adminMenuContent");

adminMenuToggle.addEventListener("click", () => {
    const isOpen = adminMenuContent.style.display !== "none";

    adminMenuContent.style.display = isOpen ? "none" : "block";
    adminMenuToggle.setAttribute("aria-expanded", !isOpen);
});