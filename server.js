require('dotenv').config();
const { 
    makeWASocket, 
    useMultiFileAuthState, 
    DisconnectReason, 
    BufferJSON 
} = require('@whiskeysockets/baileys');
const { createClient } = require('@supabase/supabase-js');
const express = require('express');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const fs = require('fs-extra');
const path = require('path');

// 1. Inisialisasi Express & Supabase
const app = express();
app.use(express.json());
const PORT = process.env.PORT || 3000;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const SESSION_ID = 'session-utama';
const AUTH_DIR = path.join(__dirname, 'baileys_auth');

// Helper untuk mengubah data Baileys ke format JSON aman (mengatasi Buffer/BigInt)
const replyStringify = (obj) => JSON.stringify(obj, BufferJSON.replacer);
const replyParse = (str) => JSON.parse(str, BufferJSON.reviver);

async function startWhatsApp() {
    await fs.ensureDir(AUTH_DIR);

    // --- TRIK RECOVERY: Unduh session lama dari Supabase sebelum Baileys menyala ---
    try {
        console.log('🔍 Memeriksa session di Supabase...');
        const { data, error } = await supabase
            .from('whatsapp_sessions')
            .select('session_data')
            .eq('id', SESSION_ID)
            .single();

        if (data && data.session_data) {
            console.log('📦 Session ditemukan! Merestorasi ke local container...');
            const files = replyParse(data.session_data);
            for (const [filename, content] of Object.entries(files)) {
                const filePath = path.join(AUTH_DIR, filename);
                await fs.outputFile(filePath, content);
            }
            console.log('✅ Restorasi session selesai.');
        } else {
            console.log('ℹ️ Tidak ada session tersimpan. Menyiapkan QR Code baru...');
        }
    } catch (err) {
        console.log('⚠️ Melewati restorasi session (Mungkin belum pernah scan atau tabel kosong).');
    }

    // 2. Inisialisasi State Autentikasi Multi File bawaan Baileys
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    // 3. Konfigurasi Client Baileys
    const sock = makeWASocket({
        auth: state,
        printQRInTerminal: false, // Kita handle manual agar tampil cantik di log cloud
        logger: pino({ level: 'silent' }), // Matikan spam log bawaan yang terlalu ramai
        browser: ['Ninja Gateway', 'Chrome', '1.0.0']
    });

    // --- TRIK BACKUP: Fungsi untuk membungkus seluruh folder auth dan dikirim ke Supabase ---
    const backupSessionToSupabase = async () => {
        try {
            const filesInDir = await fs.readdir(AUTH_DIR);
            const sessionObj = {};

            for (const filename of filesInDir) {
                // Jangan mem-backup file temporary yang sedang ditulis
                if (filename.endsWith('.tmp')) continue;
                const filePath = path.join(AUTH_DIR, filename);
                const content = await fs.readFile(filePath, 'utf8');
                sessionObj[filename] = content;
            }

            await supabase
                .from('whatsapp_sessions')
                .upsert({
                    id: SESSION_ID,
                    session_data: replyStringify(sessionObj),
                    updated_at: new Date()
                });

            console.log('💾 [Backup Success] State terbaru disinkronkan ke Supabase!');
        } catch (backupErr) {
            console.error('❌ Gagal mem-backup session ke Supabase:', backupErr);
        }
    };

    // 4. Pantau Perubahan Event Koneksi
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('👇 SILAKAN SCAN QR CODE BERIKUT PADA APLIKASI WHATSAPP ANDA 👇');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log(`🔌 Koneksi terputus karena: ${lastDisconnect?.error}. Menghubungkan ulang? ${shouldReconnect}`);
            
            if (shouldReconnect) {
                startWhatsApp(); // Reconnect otomatis jika bukan karena logout manual
            } else {
                console.log('❌ Anda telah logout dari perangkat. Menghapus data lokal...');
                await fs.remove(AUTH_DIR);
                await supabase.from('whatsapp_sessions').delete().eq('id', SESSION_ID);
            }
        } else if (connection === 'open') {
            console.log('🚀 WHATSAPP GATEWAY BERHASIL ONLINE DAN SIAP DIGUNAKAN!');
            // Backup pertama kali saat berhasil konek
            await backupSessionToSupabase();
        }
    });

    // 5. Trigger backup setiap kali ada perubahan data autentikasi (Key baru/pembaruan token)
    sock.ev.on('creds.update', async () => {
        await saveCreds();
        await backupSessionToSupabase();
    });

    // --- ENDPOINT API UNTUK LARAVEL ---
    // Endpoint test untuk mengecek status gateway
    app.get('/status', (req, res) => {
        const status = sock.user ? 'Connected' : 'Disconnected';
        res.json({ status, user: sock.user || null });
    });

    // Endpoint utama kirim pesan teks
    app.post('/send-message', async (req, res) => {
        const { phone, message } = req.body;

        if (!phone || !message) {
            return res.status(400).json({ status: false, error: 'Parameter phone dan message wajib diisi.' });
        }

        try {
            // Format nomor agar sesuai dengan struktur JID WhatsApp (62xxx@s.whatsapp.net)
            let formattedPhone = phone.replace(/[^0-9]/g, '');
            if (formattedPhone.startsWith('0')) {
                formattedPhone = '62' + formattedPhone.slice(1);
            }
            const jid = `${formattedPhone}@s.whatsapp.net`;

            // Kirim pesan via Baileys
            const response = await sock.sendMessage(jid, { text: message });
            
            res.json({ status: true, message: 'Pesan berhasil dikirim!', data: response });
        } catch (apiErr) {
            console.error('Gagal mengirim pesan:', apiErr);
            res.status(500).json({ status: false, error: apiErr.message });
        }
    });
}

// CRON JOB / KICKER ENDPOINT (Mencegah Render Sleep di Paket Free)
app.get('/ping', (req, res) => {
    res.send('PONG! Server Tetap Terjaga.');
});

app.listen(PORT, () => {
    console.log(`🌐 API Gateway berjalan di port ${PORT}`);
    startWhatsApp();
});