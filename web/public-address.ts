// Hostnames that resolve only inside private networks, by IANA reservation or common local convention.
const LOCAL_SUFFIX = /\.(localhost|local|lan|home|internal|intranet|corp|private|home\.arpa|test|example|invalid)$/;
// Heuristic only: the browser's address shows how this account is reached, not every route to the server.
export function publicAddress(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
    if (v4) {
        const a = +v4[1], b = +v4[2];
        return !(a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32)
            || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128));
    }
    if (host.includes(':')) {
        // Browsers normalize IPv4-mapped addresses to two hexadecimal groups.
        const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
        if (mapped) {
            const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
            return publicAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
        }
        return !(host === '::1' || host === '::' || /^(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host));
    }
    return host.includes('.') && !LOCAL_SUFFIX.test(host);
}
