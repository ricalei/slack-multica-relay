# Resolver-only shell setup; preserve existing user configuration.
[[ -r /Users/ricalei/.zprofile ]] && source /Users/ricalei/.zprofile
if [[ -n ${MOE_RESOLVER_NODE_BIN:-} ]]; then
  export PATH="$MOE_RESOLVER_NODE_BIN:$PATH"
fi
