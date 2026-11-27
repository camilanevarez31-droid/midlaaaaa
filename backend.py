"""
MIDLA — Backend en Python (backend.py)
Servidor HTTP nativo en Python 3 (sin dependencias externas) que conserva
la estructura de datos en `datos_midla/` (usuarios.json, apuntes.json,
archivos_subidos/ y mis_descargas/) y expone la API REST en `/api/*`.

Uso directo en local:
    python3 backend.py
(Por defecto escucha en el puerto definido por PORT o 5050).
"""

import base64
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import shutil
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

# =============================================================================
# CONFIGURACIÓN DE ALMACENAMIENTO (Fiel al script original de MIDLA)
# =============================================================================

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _resolve_data_dir():
    """Usa la carpeta raíz si tiene permisos de escritura; si no (ej. Vercel), usa /tmp."""
    if os.access(BASE_DIR, os.W_OK):
        return BASE_DIR
    tmp_dir = os.path.join("/tmp", "midla_datos")
    os.makedirs(tmp_dir, exist_ok=True)
    return tmp_dir


CARPETA_DATOS = _resolve_data_dir()
CARPETA_APUNTES = os.path.join(CARPETA_DATOS, "archivos_subidos")
CARPETA_DESCARGAS = os.path.join(CARPETA_DATOS, "mis_descargas")
ARCHIVO_USUARIOS = os.path.join(CARPETA_DATOS, "usuarios.json")
ARCHIVO_APUNTES = os.path.join(CARPETA_DATOS, "apuntes.json")

CARRERAS = {
    1: "Diseño gráfico",
    2: "Negocios internacionales",
    3: "Administración de empresas",
    4: "Marketing",
}
CARRERAS_VALIDAS = set(CARRERAS.values())

MAX_FILE_BYTES = 8 * 1024 * 1024  # 8 MB máximo por archivo adjunto
SESSION_TTL_SECONDS = 60 * 60 * 12  # 12 horas

# Bloqueo para operaciones atómicas sobre los archivos JSON
DATA_LOCK = threading.Lock()

# Sesiones activas en memoria: { token: {"username": str, "expires_at": float} }
SESSIONS = {}


def inicializar_almacenamiento():
    """Inicializa usuarios.json y apuntes.json en la raíz (o /tmp si es solo lectura)."""
    seed_usuarios = os.path.join(BASE_DIR, "usuarios.json")
    seed_apuntes = os.path.join(BASE_DIR, "apuntes.json")

    if not os.path.exists(ARCHIVO_USUARIOS):
        if os.path.exists(seed_usuarios) and os.path.abspath(seed_usuarios) != os.path.abspath(ARCHIVO_USUARIOS):
            shutil.copy2(seed_usuarios, ARCHIVO_USUARIOS)
        else:
            with open(ARCHIVO_USUARIOS, "w", encoding="utf-8") as f:
                json.dump([], f, indent=4, ensure_ascii=False)

    if not os.path.exists(ARCHIVO_APUNTES):
        if os.path.exists(seed_apuntes) and os.path.abspath(seed_apuntes) != os.path.abspath(ARCHIVO_APUNTES):
            shutil.copy2(seed_apuntes, ARCHIVO_APUNTES)
        else:
            ejemplo = [
                {
                    "id": 1,
                    "titulo": "Guía de composición y color",
                    "carrera": "Diseño gráfico",
                    "precio": 50.0,
                    "autor": "sistema_midla",
                    "archivo_guardado": "",
                    "compradores": [],
                },
                {
                    "id": 2,
                    "titulo": "Resumen práctico de Incoterms y logística",
                    "carrera": "Negocios internacionales",
                    "precio": 75.0,
                    "autor": "sistema_midla",
                    "archivo_guardado": "",
                    "compradores": [],
                },
                {
                    "id": 3,
                    "titulo": "Fórmulas de punto de equilibrio y flujo de caja",
                    "carrera": "Administración de empresas",
                    "precio": 60.0,
                    "autor": "sistema_midla",
                    "archivo_guardado": "",
                    "compradores": [],
                },
            ]
            with open(ARCHIVO_APUNTES, "w", encoding="utf-8") as f:
                json.dump(ejemplo, f, indent=4, ensure_ascii=False)


def cargar_json(ruta):
    with open(ruta, "r", encoding="utf-8") as f:
        return json.load(f)


def guardar_json(ruta, datos):
    temp_ruta = f"{ruta}.tmp"
    with open(temp_ruta, "w", encoding="utf-8") as f:
        json.dump(datos, f, indent=4, ensure_ascii=False)
    os.replace(temp_ruta, ruta)


# =============================================================================
# SEGURIDAD DE CONTRASEÑAS, SESIONES Y RUTAS DE ARCHIVOS
# =============================================================================


def hash_password(password):
    """Genera hash PBKDF2-HMAC-SHA256 con sal aleatoria."""
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"pbkdf2_sha256${salt}${dk.hex()}"


def verify_password(password, stored_hash):
    """Verifica contraseñas PBKDF2 y mantiene compatibilidad con SHA-256 previo."""
    if not stored_hash:
        return False
    if stored_hash.startswith("pbkdf2_sha256$"):
        parts = stored_hash.split("$", 2)
        if len(parts) != 3:
            return False
        _, salt, expected_hex = parts
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
        return hmac.compare_digest(dk.hex(), expected_hex)
    # Compatibilidad si ya existía usuarios.json generado en consola con sha256 simple
    legacy_hex = hashlib.sha256(password.encode("utf-8")).hexdigest()
    return hmac.compare_digest(legacy_hex, stored_hash)


def sanitize_filename(filename):
    base = os.path.basename(filename or "").strip()
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", base)
    cleaned = cleaned.lstrip(".")
    return cleaned[:100] if cleaned else "apunte.bin"


def resolve_confined_path(base_dir, *parts):
    """Garantiza que la ruta final permanezca estrictamente dentro de base_dir."""
    base_real = os.path.realpath(base_dir)
    target_real = os.path.realpath(os.path.join(base_real, *parts))
    if not target_real.startswith(base_real + os.sep):
        raise ValueError("Ruta fuera del directorio permitido")
    return target_real


_FALLBACK_SECRET = secrets.token_bytes(32)


def _get_session_secret():
    env_secret = os.environ.get("MIDLA_SESSION_SECRET", "").strip()
    if env_secret:
        return env_secret.encode("utf-8")
    return _FALLBACK_SECRET


def _b64u_encode(raw_bytes):
    return base64.urlsafe_b64encode(raw_bytes).rstrip(b"=").decode("ascii")


def _b64u_decode(text):
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode((text + pad).encode("ascii"))


def create_session(username):
    payload_bytes = json.dumps(
        {"u": username, "exp": int(time.time()) + SESSION_TTL_SECONDS},
        separators=(",", ":"),
    ).encode("utf-8")
    payload_b64 = _b64u_encode(payload_bytes)
    sig = hmac.new(_get_session_secret(), payload_b64.encode("ascii"), hashlib.sha256).digest()
    token = f"{payload_b64}.{_b64u_encode(sig)}"
    SESSIONS[token] = {
        "username": username,
        "expires_at": time.time() + SESSION_TTL_SECONDS,
    }
    return token


def get_authenticated_username(headers):
    auth = headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        return None
    token = auth[7:].strip()
    if not token:
        return None

    # Verifica firma HMAC sin estado (funciona entre instancias si MIDLA_SESSION_SECRET está definido)
    if "." in token:
        try:
            payload_b64, sig_b64 = token.split(".", 1)
            expected_sig = hmac.new(
                _get_session_secret(), payload_b64.encode("ascii"), hashlib.sha256
            ).digest()
            if hmac.compare_digest(_b64u_encode(expected_sig), sig_b64):
                data = json.loads(_b64u_decode(payload_b64).decode("utf-8"))
                if float(data.get("exp", 0)) > time.time():
                    return str(data.get("u", "")) or None
        except Exception:
            pass

    session = SESSIONS.get(token)
    if not session:
        return None
    if session["expires_at"] < time.time():
        SESSIONS.pop(token, None)
        return None
    return session["username"]


def public_user(u):
    return {
        "username": u["username"],
        "carrera": u["carrera"],
        "saldo": round(float(u["saldo"]), 2),
    }


def build_user_dashboard(user, apuntes):
    uname_lower = user["username"].lower()
    disponibles = [
        {
            "id": a["id"],
            "titulo": a["titulo"],
            "carrera": a["carrera"],
            "precio": round(float(a["precio"]), 2),
            "autor": a["autor"],
            "tiene_archivo": bool(a.get("archivo_guardado")),
            "nombre_archivo": a.get("archivo_guardado", ""),
        }
        for a in apuntes
        if a["autor"].lower() != uname_lower
        and user["username"] not in a.get("compradores", [])
    ]
    mios = [
        {
            "id": a["id"],
            "titulo": a["titulo"],
            "carrera": a["carrera"],
            "precio": round(float(a["precio"]), 2),
            "ventas": len(a.get("compradores", [])),
            "tiene_archivo": bool(a.get("archivo_guardado")),
            "nombre_archivo": a.get("archivo_guardado", ""),
        }
        for a in apuntes
        if a["autor"].lower() == uname_lower
    ]
    comprados = [
        {
            "id": a["id"],
            "titulo": a["titulo"],
            "carrera": a["carrera"],
            "precio": round(float(a["precio"]), 2),
            "autor": a["autor"],
            "tiene_archivo": bool(a.get("archivo_guardado")),
            "nombre_archivo": a.get("archivo_guardado", ""),
        }
        for a in apuntes
        if user["username"] in a.get("compradores", [])
    ]
    return {"apuntes": disponibles, "publicados": mios, "comprados": comprados}


# =============================================================================
# MANEJADOR HTTP DE LA API PYTHON + ARCHIVOS ESTÁTICOS OPCIONALES
# =============================================================================


class handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        # Registro limpio en consola sin exponer credenciales ni tokens
        print(f"[MIDLA-PY] {self.address_string()} - {format % args}")

    def send_json(self, status_code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None, "Cabecera Content-Length inválida."
        if length <= 0 or length > 14 * 1024 * 1024:
            return None, "Tamaño de solicitud inválido o excede el límite permitido."
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None, "Cuerpo JSON inválido."
        if not isinstance(data, dict):
            return None, "Se esperaba un objeto JSON."
        return data, None

    def require_user(self, usuarios):
        username = get_authenticated_username(self.headers)
        if not username:
            return None
        for u in usuarios:
            if u["username"].lower() == username.lower():
                return u
        return None

    def _resolve_route_path(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path in ("/api/index.py", "/backend.py"):
            qs = parse_qs(parsed.query)
            sub = qs.get("path", [""])[0].lstrip("/")
            return f"/api/{sub}" if sub else "/api"
        return path

    # -------------------------------------------------------------------------
    # RUTAS GET
    # -------------------------------------------------------------------------
    def do_GET(self):
        path = self._resolve_route_path()

        if path == "/api/health":
            return self.send_json(200, {"ok": True, "engine": "python"})

        if path == "/api/carreras":
            return self.send_json(
                200,
                {"carreras": [{"id": k, "nombre": v} for k, v in CARRERAS.items()]},
            )

        if path == "/api/me":
            with DATA_LOCK:
                usuarios = cargar_json(ARCHIVO_USUARIOS)
                user = self.require_user(usuarios)
                if not user:
                    return self.send_json(401, {"error": "Sesión no válida o expirada."})
                return self.send_json(200, {"usuario": public_user(user)})

        if path == "/api/dashboard":
            with DATA_LOCK:
                usuarios = cargar_json(ARCHIVO_USUARIOS)
                user = self.require_user(usuarios)
                if not user:
                    return self.send_json(401, {"error": "Sesión no válida o expirada."})
                apuntes = cargar_json(ARCHIVO_APUNTES)
                dash = build_user_dashboard(user, apuntes)
                return self.send_json(200, {"usuario": public_user(user), **dash})

        if path == "/api/apuntes":
            with DATA_LOCK:
                usuarios = cargar_json(ARCHIVO_USUARIOS)
                user = self.require_user(usuarios)
                if not user:
                    return self.send_json(401, {"error": "Debes iniciar sesión para ver el catálogo."})
                apuntes = cargar_json(ARCHIVO_APUNTES)
                disponibles = [
                    {
                        "id": a["id"],
                        "titulo": a["titulo"],
                        "carrera": a["carrera"],
                        "precio": round(float(a["precio"]), 2),
                        "autor": a["autor"],
                        "tiene_archivo": bool(a.get("archivo_guardado")),
                        "nombre_archivo": a.get("archivo_guardado", ""),
                    }
                    for a in apuntes
                    if a["autor"].lower() != user["username"].lower()
                    and user["username"] not in a.get("compradores", [])
                ]
                return self.send_json(200, {"apuntes": disponibles})

        if path == "/api/mis-apuntes":
            with DATA_LOCK:
                usuarios = cargar_json(ARCHIVO_USUARIOS)
                user = self.require_user(usuarios)
                if not user:
                    return self.send_json(401, {"error": "Debes iniciar sesión."})
                apuntes = cargar_json(ARCHIVO_APUNTES)
                mios = [
                    {
                        "id": a["id"],
                        "titulo": a["titulo"],
                        "carrera": a["carrera"],
                        "precio": round(float(a["precio"]), 2),
                        "ventas": len(a.get("compradores", [])),
                        "tiene_archivo": bool(a.get("archivo_guardado")),
                        "nombre_archivo": a.get("archivo_guardado", ""),
                    }
                    for a in apuntes
                    if a["autor"].lower() == user["username"].lower()
                ]
                comprados = [
                    {
                        "id": a["id"],
                        "titulo": a["titulo"],
                        "carrera": a["carrera"],
                        "precio": round(float(a["precio"]), 2),
                        "autor": a["autor"],
                        "tiene_archivo": bool(a.get("archivo_guardado")),
                        "nombre_archivo": a.get("archivo_guardado", ""),
                    }
                    for a in apuntes
                    if user["username"] in a.get("compradores", [])
                ]
                return self.send_json(200, {"publicados": mios, "comprados": comprados})

        # Descarga protegida: /api/apuntes/<id>/descargar
        match_dl = re.fullmatch(r"/api/apuntes/(\d+)/descargar", path)
        if match_dl:
            apunte_id = int(match_dl.group(1))
            return self.handle_download_apunte(apunte_id)

        if path.startswith("/api/"):
            return self.send_json(404, {"error": "Ruta de API no encontrada."})

        # Si backend.py se ejecuta de forma independiente, sirve archivos de la raíz
        return self.serve_static_root(path)

    def handle_download_apunte(self, apunte_id):
        with DATA_LOCK:
            usuarios = cargar_json(ARCHIVO_USUARIOS)
            user = self.require_user(usuarios)
            if not user:
                return self.send_json(401, {"error": "Debes iniciar sesión para descargar."})

            apuntes = cargar_json(ARCHIVO_APUNTES)
            apunte = next((a for a in apuntes if a["id"] == apunte_id), None)
            if not apunte:
                return self.send_json(404, {"error": "Apunte no encontrado."})

            es_autor = apunte["autor"].lower() == user["username"].lower()
            es_comprador = user["username"] in apunte.get("compradores", [])
            if not (es_autor or es_comprador):
                return self.send_json(403, {"error": "No tienes permiso para descargar este apunte."})

            nombre_archivo = apunte.get("archivo_guardado", "")
            if not nombre_archivo:
                return self.send_json(404, {"error": "Este apunte no tiene archivo adjunto."})

            try:
                ruta_usuario = resolve_confined_path(CARPETA_DESCARGAS, user["username"], nombre_archivo)
                ruta_origen = resolve_confined_path(CARPETA_APUNTES, nombre_archivo)
            except ValueError:
                return self.send_json(400, {"error": "Nombre de archivo inválido."})

            ruta_final = ruta_usuario if os.path.isfile(ruta_usuario) else ruta_origen
            if not os.path.isfile(ruta_final):
                return self.send_json(404, {"error": "El archivo físico no existe en el servidor."})

            with open(ruta_final, "rb") as f:
                contenido = f.read()

        ctype, _ = mimetypes.guess_type(nombre_archivo)
        self.send_response(200)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header(
            "Content-Disposition",
            f'attachment; filename="{sanitize_filename(nombre_archivo)}"',
        )
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(contenido)))
        self.end_headers()
        self.wfile.write(contenido)

    def serve_static_root(self, req_path):
        clean_rel = "index.html" if req_path in ("", "/") else unquote(req_path).lstrip("/")
        if clean_rel not in ("index.html", "styles.css", "app.js"):
            return self.send_json(404, {"error": "Archivo no encontrado."})
        try:
            full_path = resolve_confined_path(BASE_DIR, clean_rel)
        except ValueError:
            return self.send_json(403, {"error": "Acceso denegado."})
        if not os.path.isfile(full_path):
            return self.send_json(404, {"error": "Archivo no encontrado."})

        ctype, _ = mimetypes.guess_type(full_path)
        with open(full_path, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", f"{ctype or 'application/octet-stream'}; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # -------------------------------------------------------------------------
    # RUTAS POST
    # -------------------------------------------------------------------------
    def do_POST(self):
        path = self._resolve_route_path()

        if path == "/api/register":
            return self.handle_register()
        if path == "/api/login":
            return self.handle_login()
        if path == "/api/logout":
            return self.handle_logout()
        if path == "/api/recargar":
            return self.handle_recargar()
        if path == "/api/apuntes":
            return self.handle_subir_apunte()

        match_buy = re.fullmatch(r"/api/apuntes/(\d+)/comprar", path)
        if match_buy:
            return self.handle_comprar_apunte(int(match_buy.group(1)))

        return self.send_json(404, {"error": "Ruta de API no encontrada."})

    def handle_register(self):
        data, err = self.read_json_body()
        if err:
            return self.send_json(400, {"error": err})

        username = str(data.get("username", "")).strip()
        password = str(data.get("password", "")).strip()
        carrera_raw = data.get("carrera")
        saldo_raw = data.get("saldo", 0)

        if not username or len(username) < 2 or len(username) > 32:
            return self.send_json(400, {"error": "El nombre de usuario debe tener entre 2 y 32 caracteres."})
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", username):
            return self.send_json(400, {"error": "El usuario solo puede usar letras, números, punto, guion y guion bajo."})
        if len(password) < 4:
            return self.send_json(400, {"error": "La contraseña debe tener al menos 4 caracteres."})

        # Aceptar ID de carrera (1-4) o nombre exacto
        if isinstance(carrera_raw, int) and carrera_raw in CARRERAS:
            carrera = CARRERAS[carrera_raw]
        elif str(carrera_raw).isdigit() and int(carrera_raw) in CARRERAS:
            carrera = CARRERAS[int(carrera_raw)]
        elif str(carrera_raw) in CARRERAS_VALIDAS:
            carrera = str(carrera_raw)
        else:
            return self.send_json(400, {"error": "Selecciona una carrera válida (1-4)."})

        try:
            saldo_inicial = round(float(saldo_raw), 2)
        except (TypeError, ValueError):
            return self.send_json(400, {"error": "Ingresa un saldo inicial numérico válido."})
        if saldo_inicial < 0:
            return self.send_json(400, {"error": "El saldo inicial debe ser mayor o igual a $0."})

        with DATA_LOCK:
            usuarios = cargar_json(ARCHIVO_USUARIOS)
            if any(u["username"].lower() == username.lower() for u in usuarios):
                return self.send_json(409, {"error": "Ese nombre de usuario ya existe."})

            nuevo_usuario = {
                "username": username,
                "password_hash": hash_password(password),
                "carrera": carrera,
                "saldo": saldo_inicial,
            }
            usuarios.append(nuevo_usuario)
            guardar_json(ARCHIVO_USUARIOS, usuarios)
            apuntes = cargar_json(ARCHIVO_APUNTES)
            dash = build_user_dashboard(nuevo_usuario, apuntes)
            token = create_session(username)

        return self.send_json(
            201,
            {
                "mensaje": f"Usuario '{username}' registrado con éxito.",
                "token": token,
                "usuario": public_user(nuevo_usuario),
                **dash,
            },
        )

    def handle_login(self):
        data, err = self.read_json_body()
        if err:
            return self.send_json(400, {"error": err})

        username = str(data.get("username", "")).strip()
        password = str(data.get("password", "")).strip()
        if not username or not password:
            return self.send_json(400, {"error": "Ingresa tu usuario y contraseña."})

        with DATA_LOCK:
            usuarios = cargar_json(ARCHIVO_USUARIOS)
            encontrado = next(
                (u for u in usuarios if u["username"].lower() == username.lower()),
                None,
            )
            if not encontrado or not verify_password(password, encontrado.get("password_hash", "")):
                return self.send_json(401, {"error": "Usuario o contraseña incorrectos."})

            # Si tenía hash SHA-256 heredado, actualizarlo a PBKDF2 en el inicio de sesión
            if not str(encontrado.get("password_hash", "")).startswith("pbkdf2_sha256$"):
                encontrado["password_hash"] = hash_password(password)
                guardar_json(ARCHIVO_USUARIOS, usuarios)

            apuntes = cargar_json(ARCHIVO_APUNTES)
            dash = build_user_dashboard(encontrado, apuntes)
            token = create_session(encontrado["username"])

        return self.send_json(
            200,
            {
                "mensaje": f"Bienvenid@, {encontrado['username']} ({encontrado['carrera']}).",
                "token": token,
                "usuario": public_user(encontrado),
                **dash,
            },
        )

    def handle_logout(self):
        auth = self.headers.get("Authorization", "")
        if auth.startswith("Bearer "):
            SESSIONS.pop(auth[7:].strip(), None)
        return self.send_json(200, {"ok": True, "mensaje": "Sesión cerrada correctamente."})

    def handle_recargar(self):
        data, err = self.read_json_body()
        if err:
            return self.send_json(400, {"error": err})

        try:
            extra = round(float(data.get("monto", 0)), 2)
        except (TypeError, ValueError):
            return self.send_json(400, {"error": "Ingresa un monto válido."})

        if extra < 1.0:
            return self.send_json(400, {"error": "El monto mínimo a recargar es $1.00."})

        with DATA_LOCK:
            usuarios = cargar_json(ARCHIVO_USUARIOS)
            user = self.require_user(usuarios)
            if not user:
                return self.send_json(401, {"error": "Debes iniciar sesión para recargar saldo."})

            user["saldo"] = round(float(user["saldo"]) + extra, 2)
            guardar_json(ARCHIVO_USUARIOS, usuarios)
            updated = public_user(user)

        return self.send_json(
            200,
            {
                "mensaje": f"Saldo actualizado: ${updated['saldo']:.2f}.",
                "usuario": updated,
            },
        )

    def handle_subir_apunte(self):
        data, err = self.read_json_body()
        if err:
            return self.send_json(400, {"error": err})

        titulo = str(data.get("titulo", "")).strip()
        carrera_raw = data.get("carrera")
        precio_raw = data.get("precio", 0)
        archivo_nombre = str(data.get("archivo_nombre", "")).strip()
        archivo_base64 = str(data.get("archivo_base64", "")).strip()

        if not titulo or len(titulo) > 140:
            return self.send_json(400, {"error": "El título del apunte es obligatorio (máximo 140 caracteres)."})

        if isinstance(carrera_raw, int) and carrera_raw in CARRERAS:
            carrera = CARRERAS[carrera_raw]
        elif str(carrera_raw).isdigit() and int(carrera_raw) in CARRERAS:
            carrera = CARRERAS[int(carrera_raw)]
        elif str(carrera_raw) in CARRERAS_VALIDAS:
            carrera = str(carrera_raw)
        else:
            return self.send_json(400, {"error": "Elige una carrera válida (1-4)."})

        try:
            precio = round(float(precio_raw), 2)
        except (TypeError, ValueError):
            return self.send_json(400, {"error": "Ingresa un precio válido."})
        if precio < 0:
            return self.send_json(400, {"error": "El precio debe ser mayor o igual a $0."})

        with DATA_LOCK:
            usuarios = cargar_json(ARCHIVO_USUARIOS)
            user = self.require_user(usuarios)
            if not user:
                return self.send_json(401, {"error": "Debes iniciar sesión para subir apuntes."})

            archivo_guardado = ""
            if archivo_base64 and archivo_nombre:
                # Limpiar prefijo data:...;base64, si viene del navegador
                if "," in archivo_base64 and archivo_base64.startswith("data:"):
                    archivo_base64 = archivo_base64.split(",", 1)[1]
                try:
                    raw_bytes = base64.b64decode(archivo_base64, validate=True)
                except Exception:
                    return self.send_json(400, {"error": "El archivo adjunto no pudo procesarse."})

                if len(raw_bytes) > MAX_FILE_BYTES:
                    return self.send_json(400, {"error": "El archivo excede el límite de 8 MB."})

                nombre_base = sanitize_filename(archivo_nombre)
                nombre_unico = f"{user['username']}_{int(time.time())}_{nombre_base}"
                try:
                    destino = resolve_confined_path(CARPETA_APUNTES, nombre_unico)
                except ValueError:
                    return self.send_json(400, {"error": "Nombre de archivo inválido."})

                os.makedirs(CARPETA_APUNTES, exist_ok=True)
                with open(destino, "wb") as f:
                    f.write(raw_bytes)
                archivo_guardado = nombre_unico

            apuntes = cargar_json(ARCHIVO_APUNTES)
            nuevo_id = max([a["id"] for a in apuntes], default=0) + 1
            nuevo_apunte = {
                "id": nuevo_id,
                "titulo": titulo,
                "carrera": carrera,
                "precio": precio,
                "autor": user["username"],
                "archivo_guardado": archivo_guardado,
                "compradores": [],
            }
            apuntes.append(nuevo_apunte)
            guardar_json(ARCHIVO_APUNTES, apuntes)

        return self.send_json(
            201,
            {
                "mensaje": f"Apunte '{titulo}' publicado con ID #{nuevo_id}.",
                "apunte": {
                    "id": nuevo_apunte["id"],
                    "titulo": nuevo_apunte["titulo"],
                    "carrera": nuevo_apunte["carrera"],
                    "precio": nuevo_apunte["precio"],
                    "autor": nuevo_apunte["autor"],
                    "tiene_archivo": bool(archivo_guardado),
                    "nombre_archivo": archivo_guardado,
                },
            },
        )

    def handle_comprar_apunte(self, apunte_id):
        with DATA_LOCK:
            usuarios = cargar_json(ARCHIVO_USUARIOS)
            user = self.require_user(usuarios)
            if not user:
                return self.send_json(401, {"error": "Debes iniciar sesión para comprar."})

            apuntes = cargar_json(ARCHIVO_APUNTES)
            apunte = next((a for a in apuntes if a["id"] == apunte_id), None)
            if not apunte:
                return self.send_json(404, {"error": "Apunte no encontrado."})

            if apunte["autor"].lower() == user["username"].lower():
                return self.send_json(400, {"error": "No puedes comprar tu propio apunte."})

            if user["username"] in apunte.get("compradores", []):
                return self.send_json(400, {"error": "Ya compraste este apunte anteriormente."})

            precio = round(float(apunte["precio"]), 2)
            saldo_actual = round(float(user["saldo"]), 2)
            if saldo_actual < precio:
                return self.send_json(400, {"error": "Saldo insuficiente para comprar este apunte."})

            # Cobrar al comprador y abonar al vendedor si existe en usuarios.json
            user["saldo"] = round(saldo_actual - precio, 2)
            for u in usuarios:
                if u["username"].lower() == apunte["autor"].lower():
                    u["saldo"] = round(float(u["saldo"]) + precio, 2)
                    break

            apunte.setdefault("compradores", []).append(user["username"])

            # Copiar archivo a mis_descargas/<username>/ si hay archivo adjunto
            archivo_guardado = apunte.get("archivo_guardado", "")
            descargado_local = False
            if archivo_guardado:
                try:
                    origen = resolve_confined_path(CARPETA_APUNTES, archivo_guardado)
                    if os.path.isfile(origen):
                        carpeta_usuario = resolve_confined_path(CARPETA_DESCARGAS, user["username"])
                        os.makedirs(carpeta_usuario, exist_ok=True)
                        destino_usuario = resolve_confined_path(carpeta_usuario, archivo_guardado)
                        shutil.copy2(origen, destino_usuario)
                        descargado_local = True
                except ValueError:
                    pass

            guardar_json(ARCHIVO_USUARIOS, usuarios)
            guardar_json(ARCHIVO_APUNTES, apuntes)
            updated_user = public_user(user)

        return self.send_json(
            200,
            {
                "mensaje": f"Compraste '{apunte['titulo']}'. Nuevo saldo: ${updated_user['saldo']:.2f}.",
                "usuario": updated_user,
                "descargado_en_servidor": descargado_local,
                "tiene_archivo": bool(archivo_guardado),
                "apunte_id": apunte["id"],
            },
        )


# Compatibilidad con Python serverless en Vercel
inicializar_almacenamiento()
MidlaHandler = handler


def main():
    inicializar_almacenamiento()
    port = int(os.environ.get("MIDLA_PY_PORT") or os.environ.get("PORT") or "5050")
    server = ThreadingHTTPServer(("127.0.0.1", port), handler)
    print(f"✨ Backend Python de MIDLA escuchando en http://127.0.0.1:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nDeteniendo backend Python de MIDLA...")
        server.server_close()


if __name__ == "__main__":
    main()
