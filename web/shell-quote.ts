// Names with control characters use ANSI-C quoting, so pasted text never carries
// raw escape, newline or line-editing bytes into the shell.
export function shellQuote(path: string): string {
    if (!/[\x00-\x1f\x7f-\x9f]/.test(path)) return `'${path.replace(/'/g, `'\\''`)}'`;
    return `$'${path.replace(/[\\'\x00-\x1f\x7f-\x9f]/g, char => {
        if (char === '\\' || char === "'") return '\\' + char;
        const code = char.charCodeAt(0).toString(16).padStart(2, '0');
        return (char < '\x80' ? '\\x' : '\\u00') + code;
    })}'`;
}
