# Resolver-only shell setup; preserve existing user configuration.
[[ -r /Users/ricalei/.zshenv ]] && source /Users/ricalei/.zshenv
if [[ -n ${MOE_RESOLVER_NODE_BIN:-} ]]; then
  export PATH="$MOE_RESOLVER_NODE_BIN:$PATH"
fi
