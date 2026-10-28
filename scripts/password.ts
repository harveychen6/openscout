import { passwordHash } from '../src/auth.js';
// Read from stdin only: no password in shell arguments, history or environment.
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 1024) throw new Error('输入过长');
}
console.log(passwordHash(input.replace(/\r?\n$/, '')));
