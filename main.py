from fastapi import FastAPI


app = FastAPI(title="Apaaman Python Starter")


@app.get("/")
def read_root() -> dict[str, str]:
    return {"message": "Welcome to the Apaaman Python app"}


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
