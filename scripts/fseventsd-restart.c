/*
 * The program the opt-in automatic fseventsd restart's launchd job runs
 * (docs/fseventsd.md, "Automatic restart"). macOS names a background item in
 * Login Items after the signed program its job runs, so a job that ran
 * /bin/sh read as "sh, Item from unidentified developer"; this program ships
 * signed with the app's release identity and only hands over to the system
 * shell.
 *
 * Its one argument comes from the job's root-owned launchd definition, never
 * from the account: the root-owned script beside it. It passes on no
 * environment value. Run by anyone else it runs with their rights only.
 */
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc != 2 || argv[1][0] != '/') return 64;
  char *const args[] = {"/bin/sh", argv[1], 0};
  char *const env[] = {"PATH=/usr/bin:/bin:/usr/sbin:/sbin", 0};
  execve("/bin/sh", args, env);
  return 71;
}
