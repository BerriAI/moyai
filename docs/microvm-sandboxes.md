# Run sandboxes in microVMs on AWS

By default each Moyai sandbox is a Kubernetes Pod that shares its node's Linux kernel. If your security policy requires hardware-virtualized isolation, the kind AWS Lambda gets from Firecracker microVMs, you can have OpenSandbox run every sandbox Pod inside its own lightweight VM with [Kata Containers](https://katacontainers.io/). Moyai needs no code or chart changes: OpenSandbox applies the VM runtime to each sandbox it creates, including the sandboxes in Moyai's warm pool.

AWS Lambda itself is not a supported sandbox provider, and it is not a good fit for one. A Lambda invocation stops after 15 minutes and accepts no inbound connections. A Moyai sandbox is a long-lived runner that the server connects to for the length of a session.

## What you need

- An EKS node group whose nodes expose `/dev/kvm`. On EC2 that means a bare-metal instance type, such as `m7i.metal-24xl` or `c6i.metal`. Label and taint the group so only sandboxes land on it, for example label `moyai.ai/sandbox-vm=true` and taint `moyai.ai/sandbox-vm=true:NoSchedule`.
- Kata Containers on those nodes. Install it with the [kata-deploy Helm chart](https://github.com/kata-containers/kata-containers/tree/main/tools/packaging/kata-deploy/helm-chart), restricted to the node group. The chart creates `RuntimeClass` objects such as `kata-qemu`, `kata-clh`, and `kata-fc`.
- OpenSandbox and Moyai installed as described in [Deploy Moyai](deploy.md).

## Pin the RuntimeClass to the VM nodes

Add scheduling to the `RuntimeClass` you plan to use, so that Kubernetes adds the node selector and toleration to every sandbox Pod that uses it:

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: kata-qemu
handler: kata-qemu
scheduling:
  nodeSelector:
    moyai.ai/sandbox-vm: "true"
  tolerations:
    - key: moyai.ai/sandbox-vm
      operator: Equal
      value: "true"
      effect: NoSchedule
```

## Turn on the VM runtime in OpenSandbox

Add a `[secure_runtime]` section to the OpenSandbox server's `config.toml`. With the OpenSandbox umbrella chart, that file is the `opensandbox-server.configToml` value. This value replaces the whole file, so start from the default in the [server chart's `values.yaml`](https://github.com/alibaba/OpenSandbox/blob/release-1.3.1/manifests/charts/server/values.yaml) and append:

```toml
[secure_runtime]
type = "kata"
k8s_runtime_class = "kata-qemu"
```

Then run the `helm upgrade --install opensandbox ...` command from the deployment guide again with this value added. On startup the server checks that the `RuntimeClass` exists and refuses to start if it does not. See [OpenSandbox's secure container guide](https://github.com/alibaba/OpenSandbox/blob/release-1.3.1/docs/guides/secure-container.md) for every option.

Choosing a runtime:

| `k8s_runtime_class` | VMM | Notes |
| --- | --- | --- |
| `kata-qemu` | QEMU | Recommended. Full syscall compatibility and works with OpenSandbox egress policy. |
| `kata-clh` | Cloud Hypervisor | Lighter than QEMU and fully compatible. Use `type = "kata"`. |
| `kata-fc` | Firecracker | The same VMM as Lambda. Use `type = "firecracker"`. OpenSandbox lists its syscall compatibility as limited, so test your builds and harnesses on it first. |

## Size for VM overhead

Each sandbox now runs a guest kernel, which costs extra memory and CPU on the node beyond what the Pod requests. Leave headroom on the VM nodes, and raise sandbox sizes with `opensandbox.blueprintResources` if your workloads need it (see [Size OpenSandbox workspaces](../README.md#size-opensandbox-workspaces)). If you turn on `sandboxImagePrepull`, point its `nodeSelector` and `tolerations` at the VM node group.

## Check that it works

Start a Moyai session, then:

```bash
kubectl -n opensandbox get pods -o custom-columns=NAME:.metadata.name,RUNTIME:.spec.runtimeClassName,NODE:.spec.nodeName
```

New sandbox Pods should show your Kata `RuntimeClass` and a VM node. In the session, ask the agent to run `uname -r`. It reports the guest VM's kernel, not the node's kernel. Then run one real coding task and test a checkpoint restore.

## About the `fast-sandbox` profile

OpenSandbox also ships a native Firecracker backend called Fast Sandbox. It selects that backend only for create requests that name a template, and Moyai does not send one yet. As a result, setting `runtimeProfile: fast-sandbox` or using the `fast-sandbox-kvm` blueprint does not put sandboxes in microVMs today. Use the Kata runtime described above for VM isolation.
