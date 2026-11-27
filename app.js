/**
 * MIDLA — Cliente Web conectado al Backend Python (Raíz: app.js)
 * Consume la API REST de backend.py (/api/*) y mantiene el asistente
 * interactivo paso a paso de planes y estudio.
 */

(function () {
  "use strict";

  // =========================================================================
  // 1. ESTADO EN MEMORIA (Token nunca guardado en localStorage)
  // =========================================================================

  const state = {
    token: null,
    user: null, // { username, carrera, saldo }
    activePanel: "auth",
    catalog: [],
    publishedNotes: [],
    purchasedNotes: [],
    careerFilter: "all",
    searchQuery: "",
    // Estado del asistente paso a paso
    wizard: {
      selectedCareer: null,
      selectedBudget: null,
      precioBase: 0,
      tipoMaterial: "",
      selectedPlan: null,
    },
  };

  const WIZARD_CAREERS = [
    {
      id: 1,
      name: "Diseño gráfico",
      description: "Teoría del color, tipografía, branding y composición digital.",
      basePrice: 249,
      budgets: [
        { option: 1, label: "Menos de $100", hint: "Presupuesto inicial" },
        { option: 2, label: "$100 a $300", hint: "Acceso Estudiantes" },
        { option: 3, label: "Más de $300", hint: "Acceso Profesional" },
      ],
    },
    {
      id: 2,
      name: "Negocios internacionales",
      description: "Comercio exterior, logística global, tratados y aduanas.",
      basePrice: 349,
      budgets: [
        { option: 1, label: "Menos de $100", hint: "Presupuesto inicial" },
        { option: 2, label: "$200 a $400", hint: "Acceso Estudiantes" },
        { option: 3, label: "Más de $500", hint: "Acceso Profesional" },
      ],
    },
    {
      id: 3,
      name: "Administración de empresas",
      description: "Planeación estratégica, finanzas corporativas y liderazgo.",
      basePrice: 349,
      budgets: [
        { option: 1, label: "Menos de $100", hint: "Presupuesto inicial" },
        { option: 2, label: "$200 a $400", hint: "Acceso Estudiantes" },
        { option: 3, label: "Más de $500", hint: "Acceso Profesional" },
      ],
    },
    {
      id: 4,
      name: "Marketing",
      description: "Investigación de mercados, posicionamiento y pauta digital.",
      basePrice: 249,
      budgets: [
        { option: 1, label: "Menos de $100", hint: "Presupuesto inicial" },
        { option: 2, label: "$200 a $400", hint: "Acceso Estudiantes" },
        { option: 3, label: "Más de $500", hint: "Acceso Profesional" },
      ],
    },
    {
      id: 5,
      name: "Otra...",
      description: "Explorar disponibilidad para otra licenciatura.",
      isOther: true,
    },
  ];

  // =========================================================================
  // 2. REFERENCIAS AL DOM
  // =========================================================================

  const mainNav = document.getElementById("main-nav");
  const guestNav = document.getElementById("guest-nav");
  const btnLogout = document.getElementById("btn-logout");
  const btnGuestAction = document.getElementById("btn-guest-action");
  const userSessionBar = document.getElementById("user-session-bar");
  const userNameDisplay = document.getElementById("user-name-display");
  const userCareerDisplay = document.getElementById("user-career-display");
  const userBalanceDisplay = document.getElementById("user-balance-display");

  const feedbackEl = document.getElementById("app-feedback");
  const feedbackTextEl = document.getElementById("app-feedback-text");

  const panels = {
    auth: document.getElementById("panel-auth"),
    catalog: document.getElementById("panel-catalog"),
    upload: document.getElementById("panel-upload"),
    "my-notes": document.getElementById("panel-my-notes"),
    wizard: document.getElementById("panel-wizard"),
  };

  const tabLogin = document.getElementById("tab-login");
  const tabRegister = document.getElementById("tab-register");
  const formLogin = document.getElementById("form-login");
  const formRegister = document.getElementById("form-register");

  const catalogListEl = document.getElementById("catalog-list");
  const catalogSearchEl = document.getElementById("catalog-search");
  const purchasedNotesListEl = document.getElementById("purchased-notes-list");
  const publishedNotesListEl = document.getElementById("published-notes-list");

  const modalRecharge = document.getElementById("modal-recharge");
  const rechargeAmountInput = document.getElementById("recharge-amount");

  // =========================================================================
  // 3. UTILIDADES HTTP Y SEGURIDAD DOM
  // =========================================================================

  async function apiRequest(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (state.token) {
      headers.set("Authorization", `Bearer ${state.token}`);
    }
    if (options.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const response = await fetch(url, { ...options, headers });
    const contentType = response.headers.get("Content-Type") || "";
    const payload = contentType.includes("application/json")
      ? await response.json().catch(() => null)
      : null;

    if (!response.ok) {
      const msg =
        (payload && payload.error) ||
        `Ocurrió un error al comunicarse con Python (HTTP ${response.status}).`;
      throw new Error(msg);
    }
    if (!payload) {
      throw new Error(
        `El backend Python no devolvió JSON válido (HTTP ${response.status}).`
      );
    }
    return payload;
  }

  function showFeedback(message, isError = false) {
    feedbackTextEl.textContent = message;
    feedbackEl.classList.toggle("is-error", isError);
    feedbackEl.hidden = false;
  }

  function hideFeedback() {
    feedbackEl.hidden = true;
    feedbackTextEl.textContent = "";
  }

  function formatMoney(value) {
    return `$${Number(value || 0).toFixed(2)}`;
  }

  function switchAuthTab(mode) {
    const isLogin = mode === "login";
    tabLogin.classList.toggle("is-active", isLogin);
    tabLogin.setAttribute("aria-selected", String(isLogin));
    tabRegister.classList.toggle("is-active", !isLogin);
    tabRegister.setAttribute("aria-selected", String(!isLogin));
    formLogin.hidden = !isLogin;
    formRegister.hidden = isLogin;
  }

  function updateHeaderAndSessionBar() {
    const loggedIn = Boolean(state.user && state.token);
    mainNav.hidden = !loggedIn;
    guestNav.hidden = loggedIn;
    btnLogout.hidden = !loggedIn;
    btnGuestAction.hidden = loggedIn;
    userSessionBar.hidden = !loggedIn;

    if (loggedIn) {
      userNameDisplay.textContent = state.user.username;
      userCareerDisplay.textContent = state.user.carrera;
      userBalanceDisplay.textContent = formatMoney(state.user.saldo);
    }
  }

  function showPanel(panelKey) {
    state.activePanel = panelKey;
    Object.entries(panels).forEach(([key, el]) => {
      if (!el) return;
      if (key === panelKey) {
        el.hidden = false;
        el.classList.remove("is-visible");
        void el.offsetWidth;
        el.classList.add("is-visible");
      } else {
        el.hidden = true;
        el.classList.remove("is-visible");
      }
    });

    document.querySelectorAll("[data-nav]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.nav === panelKey);
    });
    document.querySelectorAll("[data-guest-nav]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.guestNav === panelKey);
    });
  }

  function applySessionPayload(data) {
    state.token = data.token;
    state.user = data.usuario;
    state.catalog = data.apuntes || [];
    state.publishedNotes = data.publicados || [];
    state.purchasedNotes = data.comprados || [];
    updateHeaderAndSessionBar();
    renderCatalog();
    renderMyNotes();
  }

  // =========================================================================
  // 4. AUTENTICACIÓN (LOGIN / REGISTRO / LOGOUT)
  // =========================================================================

  async function handleLoginSubmit(event) {
    event.preventDefault();
    hideFeedback();

    const username = document.getElementById("login-username").value.trim();
    const password = document.getElementById("login-password").value;
    const submitBtn = document.getElementById("btn-login-submit");
    submitBtn.disabled = true;

    try {
      const data = await apiRequest("/api/login", {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });

      if (!data.token || !data.usuario) {
        throw new Error("Respuesta de inicio de sesión incompleta.");
      }

      applySessionPayload(data);
      showFeedback(data.mensaje || "Sesión iniciada.");
      event.target.reset();
      showPanel("catalog");
    } catch (err) {
      showFeedback(err.message, true);
    } finally {
      submitBtn.disabled = false;
    }
  }

  async function handleRegisterSubmit(event) {
    event.preventDefault();
    hideFeedback();

    const username = document.getElementById("reg-username").value.trim();
    const password = document.getElementById("reg-password").value;
    const carrera = Number(document.getElementById("reg-career").value);
    const saldo = Number(document.getElementById("reg-balance").value);
    const submitBtn = document.getElementById("btn-register-submit");
    submitBtn.disabled = true;

    try {
      const data = await apiRequest("/api/register", {
        method: "POST",
        body: JSON.stringify({ username, password, carrera, saldo }),
      });

      if (!data.token || !data.usuario) {
        throw new Error("Respuesta de registro incompleta.");
      }

      applySessionPayload(data);
      showFeedback(data.mensaje || "Cuenta registrada.");
      event.target.reset();
      document.getElementById("reg-balance").value = "200";
      showPanel("catalog");
    } catch (err) {
      showFeedback(err.message, true);
    } finally {
      submitBtn.disabled = false;
    }
  }

  async function handleLogout() {
    try {
      if (state.token) {
        await apiRequest("/api/logout", { method: "POST" });
      }
    } catch {
      // Ignora error de red al cerrar sesión localmente
    }
    state.token = null;
    state.user = null;
    state.catalog = [];
    state.publishedNotes = [];
    state.purchasedNotes = [];
    updateHeaderAndSessionBar();
    showFeedback("Sesión cerrada correctamente.");
    switchAuthTab("login");
    showPanel("auth");
  }

  // =========================================================================
  // 5. CATÁLOGO Y COMPRA DE APUNTES
  // =========================================================================

  async function loadCatalog() {
    if (!state.token) return;
    const data = await apiRequest("/api/dashboard");
    if (data.usuario) {
      state.user = data.usuario;
      updateHeaderAndSessionBar();
    }
    state.catalog = data.apuntes || [];
    state.publishedNotes = data.publicados || [];
    state.purchasedNotes = data.comprados || [];
    renderCatalog();
    renderMyNotes();
  }

  function renderCatalog() {
    catalogListEl.innerHTML = "";

    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.catalog.filter((item) => {
      const matchesCareer =
        state.careerFilter === "all" || item.carrera === state.careerFilter;
      const matchesQuery =
        !q ||
        item.titulo.toLowerCase().includes(q) ||
        item.autor.toLowerCase().includes(q);
      return matchesCareer && matchesQuery;
    });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent =
        "No hay apuntes nuevos disponibles con ese filtro en este momento.";
      catalogListEl.appendChild(empty);
      return;
    }

    filtered.forEach((apunte) => {
      const card = document.createElement("article");
      card.className = "note-card";

      const top = document.createElement("div");
      const meta = document.createElement("p");
      meta.className = "note-meta";
      meta.textContent = `ID #${apunte.id} · ${apunte.carrera} · ${
        apunte.tiene_archivo ? "Con archivo adjunto" : "Sin archivo"
      }`;

      const title = document.createElement("h2");
      title.className = "note-title";
      title.textContent = apunte.titulo;

      const author = document.createElement("p");
      author.className = "note-author";
      author.textContent = `Autor: ${apunte.autor}`;

      top.appendChild(meta);
      top.appendChild(title);
      top.appendChild(author);

      const footer = document.createElement("div");
      footer.className = "note-footer";

      const price = document.createElement("span");
      price.className = "note-price tabular-nums";
      price.textContent = formatMoney(apunte.precio);

      const buyBtn = document.createElement("button");
      buyBtn.type = "button";
      buyBtn.className = "btn-primary btn-sm";
      buyBtn.textContent = "Comprar apunte";
      buyBtn.addEventListener("click", () => handleBuyNote(apunte, buyBtn));

      footer.appendChild(price);
      footer.appendChild(buyBtn);

      card.appendChild(top);
      card.appendChild(footer);
      catalogListEl.appendChild(card);
    });
  }

  async function handleBuyNote(apunte, buttonEl) {
    hideFeedback();
    buttonEl.disabled = true;
    try {
      const data = await apiRequest(`/api/apuntes/${apunte.id}/comprar`, {
        method: "POST",
      });
      state.user = data.usuario;
      updateHeaderAndSessionBar();
      showFeedback(data.mensaje);
      await loadCatalog().catch(() => {});
    } catch (err) {
      showFeedback(err.message, true);
      buttonEl.disabled = false;
    }
  }

  // =========================================================================
  // 6. SUBIR Y VENDER UN APUNTE
  // =========================================================================

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("No se pudo leer el archivo."));
      reader.readAsDataURL(file);
    });
  }

  async function handleUploadSubmit(event) {
    event.preventDefault();
    hideFeedback();

    const titulo = document.getElementById("upload-title").value.trim();
    const carrera = Number(document.getElementById("upload-career").value);
    const precio = Number(document.getElementById("upload-price").value);
    const fileInput = document.getElementById("upload-file");
    const file = fileInput.files && fileInput.files[0];

    let archivo_nombre = "";
    let archivo_base64 = "";

    if (file) {
      if (file.size > 8 * 1024 * 1024) {
        showFeedback("El archivo adjunto no puede superar los 8 MB.", true);
        return;
      }
      archivo_nombre = file.name;
      archivo_base64 = await readFileAsBase64(file);
    }

    const submitBtn = document.getElementById("btn-upload-submit");
    submitBtn.disabled = true;

    try {
      const data = await apiRequest("/api/apuntes", {
        method: "POST",
        body: JSON.stringify({
          titulo,
          carrera,
          precio,
          archivo_nombre,
          archivo_base64,
        }),
      });

      showFeedback(data.mensaje);
      event.target.reset();
      document.getElementById("upload-price").value = "50";
      document.getElementById("upload-file-status").textContent =
        "Selecciona un PDF, documento o imagen desde tu equipo (opcional).";

      await loadCatalog().catch(() => {});
      showPanel("my-notes");
    } catch (err) {
      showFeedback(err.message, true);
    } finally {
      submitBtn.disabled = false;
    }
  }

  // =========================================================================
  // 7. MIS APUNTES PUBLICADOS Y COMPRADOS + DESCARGA SEGURA
  // =========================================================================

  async function loadMyNotes() {
    await loadCatalog();
  }

  function renderMyNotes() {
    purchasedNotesListEl.innerHTML = "";
    publishedNotesListEl.innerHTML = "";

    if (state.purchasedNotes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Aún no has comprado apuntes.";
      purchasedNotesListEl.appendChild(empty);
    } else {
      state.purchasedNotes.forEach((apunte) => {
        const row = document.createElement("div");
        row.className = "compact-note-row";

        const info = document.createElement("div");
        info.className = "compact-note-info";

        const title = document.createElement("p");
        title.className = "compact-note-title";
        title.textContent = `#${apunte.id} · ${apunte.titulo}`;

        const sub = document.createElement("p");
        sub.className = "compact-note-sub";
        sub.textContent = `${apunte.carrera} · Autor: ${apunte.autor}`;

        info.appendChild(title);
        info.appendChild(sub);
        row.appendChild(info);

        if (apunte.tiene_archivo) {
          const dlBtn = document.createElement("button");
          dlBtn.type = "button";
          dlBtn.className = "btn-sky-outline btn-sm";
          dlBtn.textContent = "Descargar";
          dlBtn.addEventListener("click", () =>
            handleDownloadNote(apunte.id, apunte.nombre_archivo)
          );
          row.appendChild(dlBtn);
        }

        purchasedNotesListEl.appendChild(row);
      });
    }

    if (state.publishedNotes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "Aún no has subido apuntes.";
      publishedNotesListEl.appendChild(empty);
    } else {
      state.publishedNotes.forEach((apunte) => {
        const row = document.createElement("div");
        row.className = "compact-note-row";

        const info = document.createElement("div");
        info.className = "compact-note-info";

        const title = document.createElement("p");
        title.className = "compact-note-title";
        title.textContent = `#${apunte.id} · ${apunte.titulo}`;

        const sub = document.createElement("p");
        sub.className = "compact-note-sub tabular-nums";
        sub.textContent = `${apunte.carrera} · ${formatMoney(
          apunte.precio
        )} · Ventas: ${apunte.ventas}`;

        info.appendChild(title);
        info.appendChild(sub);
        row.appendChild(info);
        publishedNotesListEl.appendChild(row);
      });
    }
  }

  async function handleDownloadNote(apunteId, fallbackName) {
    hideFeedback();
    try {
      const response = await fetch(`/api/apuntes/${apunteId}/descargar`, {
        headers: { Authorization: `Bearer ${state.token}` },
      });
      if (!response.ok) {
        const errData = await response.json().catch(() => null);
        throw new Error(
          (errData && errData.error) || "No se pudo descargar el archivo."
        );
      }

      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = blobUrl;
      anchor.download = fallbackName || `apunte_${apunteId}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(blobUrl);
    } catch (err) {
      showFeedback(err.message, true);
    }
  }

  // =========================================================================
  // 8. RECARGA DE SALDO
  // =========================================================================

  function openRechargeModal() {
    rechargeAmountInput.value = "100";
    modalRecharge.hidden = false;
    rechargeAmountInput.focus();
  }

  function closeRechargeModal() {
    modalRecharge.hidden = true;
  }

  async function handleRechargeSubmit(event) {
    event.preventDefault();
    hideFeedback();
    const monto = Number(rechargeAmountInput.value);

    try {
      const data = await apiRequest("/api/recargar", {
        method: "POST",
        body: JSON.stringify({ monto }),
      });
      state.user = data.usuario;
      updateHeaderAndSessionBar();
      closeRechargeModal();
      showFeedback(data.mensaje);
    } catch (err) {
      showFeedback(err.message, true);
    }
  }

  // =========================================================================
  // 9. ASISTENTE DE PLANES Y ESTUDIO (WIZARD PASO A PASO)
  // =========================================================================

  const wizardViews = {
    "step-1": document.getElementById("wview-step-1"),
    "career-unavailable": document.getElementById("wview-career-unavailable"),
    "step-2": document.getElementById("wview-step-2"),
    insufficient: document.getElementById("wview-insufficient"),
    "step-3": document.getElementById("wview-step-3"),
    "step-4": document.getElementById("wview-step-4"),
    goodbye: document.getElementById("wview-goodbye"),
  };

  function showWizardStep(key, stepNum) {
    Object.entries(wizardViews).forEach(([k, el]) => {
      if (el) el.hidden = k !== key;
    });
    document.querySelectorAll("[data-wstep]").forEach((el) => {
      el.classList.toggle("is-active", Number(el.dataset.wstep) === stepNum);
    });
  }

  function initWizardCareers() {
    const container = document.getElementById("wizard-career-options");
    container.innerHTML = "";
    WIZARD_CAREERS.forEach((career) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = career.isOther
        ? "choice-card choice-card-other"
        : "choice-card";

      const content = document.createElement("div");
      content.className = "choice-content";
      const idx = document.createElement("span");
      idx.className = "choice-index";
      idx.textContent = `Opción ${career.id}`;
      const title = document.createElement("h3");
      title.className = "choice-title";
      title.textContent = career.name;
      const desc = document.createElement("p");
      desc.className = "choice-desc";
      desc.textContent = career.description;

      content.appendChild(idx);
      content.appendChild(title);
      content.appendChild(desc);

      const arrow = document.createElement("span");
      arrow.className = "choice-arrow";
      arrow.textContent = "→";

      btn.appendChild(content);
      btn.appendChild(arrow);
      btn.addEventListener("click", () => {
        if (career.isOther) {
          showWizardStep("career-unavailable", 1);
          return;
        }
        state.wizard.selectedCareer = career;
        state.wizard.precioBase = career.basePrice;
        renderWizardBudgets();
        showWizardStep("step-2", 2);
      });
      container.appendChild(btn);
    });
  }

  function renderWizardBudgets() {
    const career = state.wizard.selectedCareer;
    document.getElementById("wstep-2-meta").textContent = `Paso 2 de 4 · ${career.name}`;
    document.getElementById(
      "wstep-2-subtitle"
    ).textContent = `Opciones de presupuesto para ${career.name}.`;

    const container = document.getElementById("wizard-budget-options");
    container.innerHTML = "";
    career.budgets.forEach((b) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "choice-card budget-card";

      const content = document.createElement("div");
      content.className = "choice-content";
      const idx = document.createElement("span");
      idx.className = "choice-index";
      idx.textContent = `Presupuesto ${b.option}`;
      const amt = document.createElement("h3");
      amt.className = "budget-amount tabular-nums";
      amt.textContent = b.label;
      const hint = document.createElement("p");
      hint.className = "choice-desc";
      hint.textContent = b.hint;

      content.appendChild(idx);
      content.appendChild(amt);
      content.appendChild(hint);
      btn.appendChild(content);

      btn.addEventListener("click", () => {
        if (b.option === 1) {
          showWizardStep("insufficient", 2);
          return;
        }
        state.wizard.selectedBudget = b;
        state.wizard.tipoMaterial =
          b.option === 2 ? "Estudiantes" : "Profesional";

        document.getElementById(
          "wstep-3-meta"
        ).textContent = `Paso 3 de 4 · ${career.name} · ${b.label}`;
        document.getElementById("waccess-level-text").textContent =
          state.wizard.tipoMaterial === "Estudiantes"
            ? "Acceso: Libros y apuntes de otros estudiantes"
            : "Acceso: Libros y apuntes de maestros y profesionales";

        document.getElementById(
          "wprice-standard"
        ).textContent = `$${state.wizard.precioBase}`;
        document.getElementById(
          "wprice-premium"
        ).textContent = `$${state.wizard.precioBase + 250}`;

        showWizardStep("step-3", 3);
      });
      container.appendChild(btn);
    });
  }

  function selectWizardPlan(isPremium) {
    const price = isPremium
      ? state.wizard.precioBase + 250
      : state.wizard.precioBase;
    const name = isPremium ? "Plan Premium" : "Plan Estándar";
    state.wizard.selectedPlan = { name, price };

    document.getElementById("wsummary-level").textContent =
      state.wizard.tipoMaterial;
    document.getElementById(
      "wsummary-plan"
    ).textContent = `${name} · $${price} / mes`;
    document.getElementById("wsummary-career").textContent =
      state.wizard.selectedCareer.name;

    document.getElementById("wstudy-selector").hidden = false;
    document.getElementById("wstudy-viewer").hidden = true;
    showWizardStep("step-4", 4);
  }

  function resetWizard() {
    state.wizard.selectedCareer = null;
    state.wizard.selectedBudget = null;
    state.wizard.precioBase = 0;
    state.wizard.tipoMaterial = "";
    state.wizard.selectedPlan = null;
    showWizardStep("step-1", 1);
  }

  // =========================================================================
  // 10. EVENTOS E INICIALIZACIÓN
  // =========================================================================

  function bindEvents() {
    document
      .getElementById("brand-home-link")
      .addEventListener("click", (e) => {
        e.preventDefault();
        showPanel(state.token ? "catalog" : "auth");
      });

    document.querySelectorAll("[data-nav]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.nav;
        showPanel(target);
        if (target === "catalog") loadCatalog().catch(() => {});
        if (target === "my-notes") loadMyNotes().catch(() => {});
      });
    });

    document.querySelectorAll("[data-guest-nav]").forEach((btn) => {
      btn.addEventListener("click", () => showPanel(btn.dataset.guestNav));
    });

    btnGuestAction.addEventListener("click", () => {
      switchAuthTab("register");
      showPanel("auth");
    });

    btnLogout.addEventListener("click", handleLogout);
    document
      .getElementById("btn-close-feedback")
      .addEventListener("click", hideFeedback);

    tabLogin.addEventListener("click", () => switchAuthTab("login"));
    tabRegister.addEventListener("click", () => switchAuthTab("register"));
    formLogin.addEventListener("submit", handleLoginSubmit);
    formRegister.addEventListener("submit", handleRegisterSubmit);

    document
      .getElementById("btn-refresh-catalog")
      .addEventListener("click", () =>
        loadCatalog().catch((err) => showFeedback(err.message, true))
      );

    catalogSearchEl.addEventListener("input", () => {
      state.searchQuery = catalogSearchEl.value;
      renderCatalog();
    });

    document
      .querySelectorAll("[data-career-filter]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          document
            .querySelectorAll("[data-career-filter]")
            .forEach((b) => b.classList.remove("is-active"));
          btn.classList.add("is-active");
          state.careerFilter = btn.dataset.careerFilter;
          renderCatalog();
        });
      });

    document
      .getElementById("upload-file")
      .addEventListener("change", (event) => {
        const file = event.target.files && event.target.files[0];
        document.getElementById("upload-file-status").textContent = file
          ? `Archivo listo: ${file.name} (${Math.round(file.size / 1024)} KB)`
          : "Selecciona un PDF, documento o imagen desde tu equipo (opcional).";
      });

    document
      .getElementById("form-upload-note")
      .addEventListener("submit", handleUploadSubmit);

    document
      .getElementById("btn-refresh-my-notes")
      .addEventListener("click", () =>
        loadMyNotes().catch((err) => showFeedback(err.message, true))
      );

    document
      .getElementById("btn-open-recharge")
      .addEventListener("click", openRechargeModal);
    document
      .getElementById("btn-close-recharge")
      .addEventListener("click", closeRechargeModal);
    document
      .getElementById("btn-cancel-recharge")
      .addEventListener("click", closeRechargeModal);
    document
      .getElementById("form-recharge")
      .addEventListener("submit", handleRechargeSubmit);

    document.querySelectorAll(".js-preset-amount").forEach((btn) => {
      btn.addEventListener("click", () => {
        rechargeAmountInput.value = btn.dataset.amount;
      });
    });

    // Eventos del asistente de planes
    document
      .getElementById("wbtn-back-careers")
      .addEventListener("click", () => showWizardStep("step-1", 1));
    document
      .getElementById("wbtn-step2-back")
      .addEventListener("click", () => showWizardStep("step-1", 1));
    document
      .getElementById("wbtn-change-budget")
      .addEventListener("click", () => showWizardStep("step-2", 2));
    document
      .getElementById("wbtn-step3-back")
      .addEventListener("click", () => showWizardStep("step-2", 2));
    document
      .getElementById("wbtn-step4-back")
      .addEventListener("click", () => showWizardStep("step-3", 3));
    document
      .getElementById("wbtn-select-standard")
      .addEventListener("click", () => selectWizardPlan(false));
    document
      .getElementById("wbtn-select-premium")
      .addEventListener("click", () => selectWizardPlan(true));

    document.getElementById("wbtn-libros").addEventListener("click", () => {
      document.getElementById("wstudy-message").textContent =
        "⭐ ¡Disfruta nuestros libros, sigue estudiando! ⭐";
      document.getElementById("wstudy-selector").hidden = true;
      document.getElementById("wstudy-viewer").hidden = false;
    });

    document.getElementById("wbtn-apuntes").addEventListener("click", () => {
      document.getElementById("wstudy-message").textContent =
        "⭐ ¡Disfruta nuestros apuntes, sigue estudiando! ⭐";
      document.getElementById("wstudy-selector").hidden = true;
      document.getElementById("wstudy-viewer").hidden = false;
    });

    document.getElementById("wbtn-continue").addEventListener("click", () => {
      document.getElementById("wstudy-selector").hidden = false;
      document.getElementById("wstudy-viewer").hidden = true;
    });

    document
      .getElementById("wbtn-finish")
      .addEventListener("click", () => showWizardStep("goodbye", 4));

    document.querySelectorAll(".js-wizard-reset").forEach((btn) => {
      btn.addEventListener("click", resetWizard);
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    initWizardCareers();
    bindEvents();
    updateHeaderAndSessionBar();
    showPanel("auth");
  });
})();
