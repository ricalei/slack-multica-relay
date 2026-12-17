# Resolver-only shell setup; preserve existing user configuration.
[[ -r /Users/ricalei/.zlogin ]] && source /Users/ricalei/.zlogin
if [[ -n ${MOE_RESOLVER_NODE_BIN:-} ]]; then
  export PATH="$MOE_RESOLVER_NODE_BIN:$PATH"
fi
