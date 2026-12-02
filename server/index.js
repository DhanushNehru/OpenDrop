const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const MAX_BATCH_SIZE = 500 * 1024 * 1024; // 500 MB maximum total size per batch

const app = express();
app.use(cors());

 // Enforce a hard upper bound on total request size before Multer processes uploads.
 // This guards against bandwidth/disk DoS where many individually valid files
 // exceed MAX_BATCH_SIZE in aggregate within a single request. For body-carrying
 // methods we require a valid Content-Length so that this limit cannot be bypassed
 // via chunked/unknown-length uploads.
 app.use((req, res, next) => {
     // Only enforce for requests that are likely to carry a body (e.g. POST/PUT/PATCH)
     const method = req.method && req.method.toUpperCase();
     if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') {
         return next();
     }
     const contentLengthHeader = req.headers['content-length'];
     if (!contentLengthHeader) {
         // Reject requests without Content-Length so MAX_BATCH_SIZE cannot be bypassed
         // using chunked transfer encoding or unknown-length uploads.
         return res.status(411).json({
             error: `Content-Length header is required for upload requests and must not exceed ${MAX_BATCH_SIZE} bytes.`,
         });
     }
     const contentLength = parseInt(contentLengthHeader, 10);
     if (!Number.isFinite(contentLength) || contentLength < 0) {
         // Malformed Content-Length: reject rather than falling through to Multer.
         return res.status(411).json({
             error: `Invalid Content-Length header. A valid Content-Length up to ${MAX_BATCH_SIZE} bytes is required.`,
         });
     }
     if (contentLength > MAX_BATCH_SIZE) {
         return res.status(413).json({
             error: `Request payload too large. Maximum allowed total upload size is ${MAX_BATCH_SIZE} bytes.`,
         });
     }
     return next();
 });


// Health check endpoint for Koyeb/Render/Railway
app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// ---------------------------
// File Upload & Shareable Links
// ---------------------------

const UPLOADS_DIR = path.join(__dirname, 'uploads');
const FILE_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB

// Ensure uploads directory exists
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// In-memory metadata store: id -> { originalName, mimeType, filePath, expiresAt }
const uploadedFiles = new Map();

// In-memory batch store: batchId -> { fileIds: string[], expiresAt }
// A batch groups several uploaded files behind one shareable link.
const uploadedBatches = new Map();

function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// Remove every file in a batch together, then the batch itself.
function removeBatch(batchId) {
    const batch = uploadedBatches.get(batchId);
    if (!batch) return;
    for (const fileId of batch.fileIds) {
        const meta = uploadedFiles.get(fileId);
        if (meta) fs.unlink(meta.filePath, () => {});
        uploadedFiles.delete(fileId);
    }
    uploadedBatches.delete(batchId);
}

// Returns the live batch, or null after sending a 404/410 response.
function getLiveBatch(req, res) {
    const batchId = req.params.id;
    const batch = uploadedBatches.get(batchId);
    if (!batch) {
        res.status(404).send('Batch not found or has expired.');
        return null;
    }
    if (Date.now() > batch.expiresAt) {
        removeBatch(batchId);
        res.status(410).send('Batch has expired.');
        return null;
    }
    return batch;
}

// CRC-32 (needed by the zip format).
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32Update(crc, buf) {
    let c = crc ^ 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function crc32OfFile(filePath) {
    return new Promise((resolve, reject) => {
        let crc = 0;
        fs.createReadStream(filePath)
            .on('data', (chunk) => { crc = crc32Update(crc, chunk); })
            .on('end', () => resolve(crc))
            .on('error', reject);
    });
}

// Make zip entry names unique: "a.txt", "a (1).txt", ...
function uniqueEntryNames(names) {
    const used = new Set();
    return names.map((name) => {
        const safe = path.basename(name) || 'file';
        let candidate = safe;
        const ext = path.extname(safe);
        const base = safe.slice(0, safe.length - ext.length);
        for (let i = 1; used.has(candidate); i++) candidate = `${base} (${i})${ext}`;
        used.add(candidate);
        return candidate;
    });
}

// Stream the files as an uncompressed ("stored") zip archive, with no extra dependency.
async function streamZip(res, entries) {
    const centralRecords = [];
    let offset = 0;
    const write = (buf) => new Promise((resolve, reject) => {
        res.write(buf, (err) => (err ? reject(err) : resolve()));
    });

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const crc = await crc32OfFile(entry.filePath);
        const size = (await fs.promises.stat(entry.filePath)).size;

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);       // version needed
        local.writeUInt16LE(0x0800, 6);   // flags: UTF-8 names
        local.writeUInt16LE(0, 8);        // method: stored
        local.writeUInt16LE(0, 10);       // time
        local.writeUInt16LE(0x21, 12);    // date (1980-01-01)
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(size, 18);
        local.writeUInt32LE(size, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        await write(Buffer.concat([local, nameBuf]));

        await new Promise((resolve, reject) => {
            const rs = fs.createReadStream(entry.filePath);
            rs.on('error', reject);
            rs.on('end', resolve);
            rs.on('data', (chunk) => {
                if (!res.write(chunk)) {
                    rs.pause();
                    res.once('drain', () => rs.resume());
                }
            });
        });

        centralRecords.push({ nameBuf, crc, size, offset });
        offset += 30 + nameBuf.length + size;
    }

    const centralStart = offset;
    let centralSize = 0;
    for (const r of centralRecords) {
        const c = Buffer.alloc(46);
        c.writeUInt32LE(0x02014b50, 0);
        c.writeUInt16LE(20, 4);
        c.writeUInt16LE(20, 6);
        c.writeUInt16LE(0x0800, 8);
        c.writeUInt16LE(0, 10);
        c.writeUInt16LE(0, 12);
        c.writeUInt16LE(0x21, 14);
        c.writeUInt32LE(r.crc, 16);
        c.writeUInt32LE(r.size, 20);
        c.writeUInt32LE(r.size, 24);
        c.writeUInt16LE(r.nameBuf.length, 28);
        c.writeUInt32LE(r.offset, 42);
        const rec = Buffer.concat([c, r.nameBuf]);
        centralSize += rec.length;
        await write(rec);
    }

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(centralRecords.length, 8);
    end.writeUInt16LE(centralRecords.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(centralStart, 16);
    await write(end);
    res.end();
}

// Multer config: store in uploads/ with unique filenames
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
        const uniqueName = uuidv4() + path.extname(file.originalname);
        cb(null, uniqueName);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: MAX_FILE_SIZE }
});

// Upload endpoint
app.post('/upload', upload.single('file'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file provided' });
    }

    const fileId = uuidv4();
    const expiresAt = Date.now() + FILE_EXPIRY_MS;

    uploadedFiles.set(fileId, {
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        filePath: req.file.path,
        size: req.file.size,
        expiresAt
    });

    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const downloadUrl = `${protocol}://${host}/download/${fileId}`;

    res.json({
        id: fileId,
        url: downloadUrl,
        name: req.file.originalname,
        size: req.file.size,
        expiresIn: '24 hours'
    });
});

// Batch upload endpoint (multiple files)
app.post('/upload-batch', (req, res, next) => {
    upload.array('files', 20)(req, res, (err) => {
        if (err) {
            // Handle Multer-specific errors with clear JSON responses
            if (err instanceof multer.MulterError) {
                // Clean up any files that were already written before the error
                if (Array.isArray(req.files)) {
                    for (const file of req.files) {
                        if (file && file.path) {
                            fs.unlink(file.path, () => {
                                // Ignore cleanup errors; main error response still returned
                            });
                        }
                    }
                }

                let statusCode = 400;
                let message = 'File upload error';

                if (err.code === 'LIMIT_FILE_SIZE') {
                    statusCode = 413;
                    message = `File too large. Maximum allowed size is ${MAX_FILE_SIZE} bytes.`;
                } else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
                    statusCode = 400;
                    message = 'Too many files uploaded. Maximum allowed is 20 files per request.';
                } else if (err.message) {
                    message = err.message;
                }

                return res.status(statusCode).json({ error: message });
            }

          // Non-Multer errors: return a JSON error response instead of relying on the default HTML handler
             const statusCode = 500;
             const message = err && err.message ? err.message : 'Internal server error during file upload.';
             return res.status(statusCode).json({ error: message });
        }

        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ error: 'No files provided' });
        }

         const totalBytes = req.files.reduce((sum, file) => {
             const size = typeof file.size === 'number' ? file.size : 0;
             return sum + size;
         }, 0);
         if (totalBytes > MAX_BATCH_SIZE) {
             // Clean up uploaded files if batch size exceeds limit
             for (const file of req.files) {
                 if (file && file.path) {
                     fs.unlink(file.path, () => {
                         // Ignore cleanup errors; main error response still returned
                       });
                 }
             }
             return res.status(413).json({
                 error: `Total uploaded file size exceeds limit of ${MAX_BATCH_SIZE} bytes.`,
             });
         }

        const expiresAt = Date.now() + FILE_EXPIRY_MS;
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        const host = req.headers['x-forwarded-host'] || req.get('host');
        const isBatch = req.files.length > 1;
        const batchId = isBatch ? uuidv4() : null;
        const fileEntries = [];
        const fileIds = [];

        for (const file of req.files) {
            const fileId = uuidv4();
            uploadedFiles.set(fileId, {
                originalName: file.originalname,
                mimeType: file.mimetype,
                filePath: file.path,
                size: file.size,
                expiresAt,
            });
            fileIds.push(fileId);
            fileEntries.push({
                id: fileId,
                name: file.originalname,
                size: file.size,
                url: isBatch
                    ? `${protocol}://${host}/batch/${batchId}/file/${fileId}`
                    : `${protocol}://${host}/download/${fileId}`,
            });
        }

        const body = {
            files: fileEntries,
            totalSize: fileEntries.reduce((s, f) => s + f.size, 0),
            expiresIn: '24 hours',
        };

        if (isBatch) {
            uploadedBatches.set(batchId, { fileIds, expiresAt });
            body.batchId = batchId;
            body.url = `${protocol}://${host}/batch/${batchId}`;
            body.zipUrl = `${protocol}://${host}/batch/${batchId}/zip`;
        } else {
            // A single file keeps working as before: one direct download link.
            body.url = fileEntries[0].url;
        }

        res.json(body);
    });
});

// Batch page: lists the files in a batch with per-file and "download all" links
app.get('/batch/:id', (req, res) => {
    const batch = getLiveBatch(req, res);
    if (!batch) return;

    const id = encodeURIComponent(req.params.id);
    const rows = batch.fileIds
        .map((fileId) => ({ fileId, meta: uploadedFiles.get(fileId) }))
        .filter((r) => r.meta)
        .map(({ fileId, meta }) => `<li><span class="name">${escapeHtml(meta.originalName)}</span> <span class="size">${formatBytes(meta.size)}</span> <a href="/batch/${id}/file/${encodeURIComponent(fileId)}">Download</a></li>`)
        .join('\n');
    const expires = new Date(batch.expiresAt).toUTCString();

    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenDrop - shared files</title>
<style>
body{font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;background:#0f1115;color:#e8eaed}
h1{font-size:1.4rem}ul{list-style:none;padding:0}
li{display:flex;gap:12px;align-items:center;padding:10px 12px;margin:8px 0;background:#1a1d24;border-radius:8px}
.name{flex:1;word-break:break-all}.size{color:#9aa0a6;font-size:.85rem}
a{color:#7aa7ff}.all{display:inline-block;margin:8px 0 16px;padding:10px 16px;background:#3b6df0;color:#fff;border-radius:8px;text-decoration:none}
.note{color:#9aa0a6;font-size:.85rem}
</style></head><body>
<h1>${rows ? 'Shared files' : 'No files left'}</h1>
<a class="all" href="/batch/${id}/zip">Download all (zip)</a>
<ul>
${rows}
</ul>
<p class="note">This link expires ${escapeHtml(expires)}.</p>
</body></html>`);
});

// Download one file from a batch
app.get('/batch/:id/file/:fileId', (req, res) => {
    const batch = getLiveBatch(req, res);
    if (!batch) return;
    if (!batch.fileIds.includes(req.params.fileId)) {
        return res.status(404).send('File not found in this batch.');
    }
    const meta = uploadedFiles.get(req.params.fileId);
    if (!meta || !fs.existsSync(meta.filePath)) {
        return res.status(404).send('File not found.');
    }
    res.download(meta.filePath, meta.originalName);
});

// Download every file in a batch as one zip
app.get('/batch/:id/zip', async (req, res) => {
    const batch = getLiveBatch(req, res);
    if (!batch) return;

    const files = batch.fileIds
        .map((fileId) => uploadedFiles.get(fileId))
        .filter((meta) => meta && fs.existsSync(meta.filePath));
    if (files.length === 0) {
        return res.status(404).send('Files not found.');
    }

    const names = uniqueEntryNames(files.map((m) => m.originalName));
    const entries = files.map((m, i) => ({ name: names[i], filePath: m.filePath }));

    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', 'attachment; filename="opendrop-files.zip"');
    try {
        await streamZip(res, entries);
    } catch (err) {
        res.destroy(err);
    }
});

// Download endpoint
app.get('/download/:id', (req, res) => {
    const fileId = req.params.id;
    const meta = uploadedFiles.get(fileId);

    if (!meta) {
        return res.status(404).send('File not found or has expired.');
    }

    if (Date.now() > meta.expiresAt) {
        // Clean up expired file
        fs.unlink(meta.filePath, () => {});
        uploadedFiles.delete(fileId);
        return res.status(410).send('File has expired.');
    }

    if (!fs.existsSync(meta.filePath)) {
        uploadedFiles.delete(fileId);
        return res.status(404).send('File not found.');
    }

    res.download(meta.filePath, meta.originalName);
});

// Periodic cleanup of expired files (every 30 minutes)
setInterval(() => {
    const now = Date.now();
    uploadedBatches.forEach((batch, id) => {
        if (now > batch.expiresAt) removeBatch(id);
    });
    uploadedFiles.forEach((meta, id) => {
        if (now > meta.expiresAt) {
            fs.unlink(meta.filePath, () => {});
            uploadedFiles.delete(id);
        }
    });
}, 30 * 60 * 1000);

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Map to store connected clients
// Key: WebSocket instance
// Value: { id, name, ip, socket }
const clients = new Map();

// Helper functions for names
const ADJECTIVES = ['Cool', 'Happy', 'Brave', 'Smart', 'Swift', 'Silent', 'Mighty', 'Clever', 'Wild', 'Calm'];
const ANIMALS = ['Fox', 'Panda', 'Tiger', 'Eagle', 'Dolphin', 'Wolf', 'Owl', 'Bear', 'Falcon', 'Panther'];

function generateName() {
    const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
    const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
    return `${adj} ${animal}`;
}

// Extract IP, handling proxies
function getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
        return forwarded.split(',')[0].trim();
    }
    return req.socket.remoteAddress;
}

// Get all clients with the same IP (same network)
function getPeers(ip, excludeId) {
    const peers = [];
    clients.forEach((client) => {
        if (client.ip === ip && client.id !== excludeId) {
            peers.push({
                id: client.id,
                name: client.name
            });
        }
    });
    return peers;
}

// Send a message to a specific client
function sendToClient(targetId, message) {
    clients.forEach((client) => {
        if (client.id === targetId && client.socket.readyState === WebSocket.OPEN) {
            client.socket.send(JSON.stringify(message));
        }
    });
}

// Broadcast a message to all users on the same network (excluding sender)
function broadcastToNetwork(ip, excludeId, message) {
    clients.forEach((client) => {
        if (client.ip === ip && client.id !== excludeId && client.socket.readyState === WebSocket.OPEN) {
            client.socket.send(JSON.stringify(message));
        }
    });
}

wss.on('connection', (ws, req) => {
    const id = uuidv4();
    const name = generateName();
    const ip = getClientIp(req);

    // Register client
    clients.set(ws, { id, name, ip, socket: ws });

    console.log(`[+] Client connected: ${name} (${id}) from IP: ${ip}`);

    // Send the client their own info and the list of current peers on their network
    ws.send(JSON.stringify({
        type: 'init',
        id: id,
        name: name,
        peers: getPeers(ip, id)
    }));

    // Notify other peers on the network that a new device joined
    broadcastToNetwork(ip, id, {
        type: 'peer-joined',
        peer: { id, name }
    });

    ws.on('message', (messageAsString) => {
        let message;
        try {
            message = JSON.parse(messageAsString);
        } catch (e) {
            console.error('Invalid message format:', e);
            return;
        }

        const sender = clients.get(ws);
        if (!sender) return;

        // Routing WebRTC signaling messages
        switch (message.type) {
            case 'offer':
            case 'answer':
            case 'candidate':
                // The client should provide the target peer's ID
                if (message.target) {
                    sendToClient(message.target, {
                        ...message,
                        sender: sender.id
                    });
                }
                break;
            default:
                console.log('Unknown message type:', message.type);
        }
    });

    ws.on('close', () => {
        const client = clients.get(ws);
        if (client) {
            console.log(`[-] Client disconnected: ${client.name} (${client.id})`);
            clients.delete(ws);

            // Notify others on the network
            broadcastToNetwork(client.ip, client.id, {
                type: 'peer-left',
                peerId: client.id
            });
        }
    });
});

const PORT = process.env.PORT || 3000;

function startServer(port = PORT) {
    return server.listen(port, () => {
        console.log(`Signaling server running on port ${port}`);
    });
}

if (require.main === module && process.env.NODE_ENV !== 'test') {
    startServer();
}

module.exports = { app, server, startServer, uploadedBatches, removeBatch };
