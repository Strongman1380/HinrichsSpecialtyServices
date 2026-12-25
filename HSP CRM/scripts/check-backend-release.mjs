// Backend deployment is blocked until it can participate in the same
// verified release and recovery transaction as the CRM frontend.
console.error('Firebase deployment is disabled until coordinated release and rollback are verified.');
process.exitCode = 1;
